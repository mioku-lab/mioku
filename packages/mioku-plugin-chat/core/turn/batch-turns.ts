import type { MessageEvent, MiokuContext } from "mioku";
import type { ChatPluginContext } from "../../context";
import type { ChatConfig, ReviewMessages, TargetMessage } from "../../types";
import {
  toPendingGroupMessage,
  type CooldownBatch,
  type PendingGroupMessage,
} from "../../manage/cooldown";
import type { DynamicDelayBatch } from "../../manage/queue-processor";
import {
  buildStructuredUserInputFromEvent,
  type StructuredUserInput,
} from "../../manage/group-structured-history";
import { eventUserId, senderName } from "../../utils/sender";
import { getEventImages } from "../media/segment";
import { imageTagsForMain } from "./image-content";
import { createChatTarget } from "./target";
import { runChatTurn } from "./run-turn";

function toReviewMessages(
  messages: PendingGroupMessage[],
  contents: string[],
): ReviewMessages {
  return {
    contents,
    userNames: messages.map((m) => m.userName),
    messageIds: messages.map((m) => m.messageId),
  };
}

function toStructuredInputs(
  messages: PendingGroupMessage[],
  contents: string[],
): StructuredUserInput[] {
  return messages.map((m, index) =>
    buildStructuredUserInputFromEvent(
      m.event,
      contents[index] ?? "",
      m.timestamp,
    ),
  );
}

function mergedTargetMessage(
  review: ReviewMessages,
  first: PendingGroupMessage,
  userRole: string,
): TargetMessage {
  return {
    userName: review.userNames.join(", "),
    userId: first.userId,
    userRole,
    content: review.contents.join("\n---\n"),
    messageId: first.messageId,
    timestamp: Date.now(),
  };
}

/** 批处理消息的正文，图片按主模型能力转成标记/描述 */
async function prepareBatchContents(
  pluginCtx: ChatPluginContext,
  cfg: ChatConfig,
  groupId: string,
  selfId: string,
  messages: PendingGroupMessage[],
): Promise<{ contents: string[]; imageUrls: string[] }> {
  const imageGroups = messages.map((m) => getEventImages(m.event));
  const contents = await Promise.all(
    messages.map(async (message, index) => {
      const images = imageGroups[index] ?? [];
      if (images.length === 0) return message.content;
      const target = createChatTarget(selfId, message.userId, groupId);
      const tags = await imageTagsForMain(
        pluginCtx,
        cfg,
        target,
        images,
        "batch-image",
      );
      const imageText = tags.join(" ");
      return message.content
        ? `${message.content} ${imageText}`
        : imageText;
    }),
  );
  return {
    contents,
    imageUrls: imageGroups.flat().map((image) => image.url),
  };
}

/** 冷却期间攒下的消息，冷却结束后一次回顾 */
export async function runCooldownReview(
  pluginCtx: ChatPluginContext,
  batch: CooldownBatch,
): Promise<void> {
  const { groupId, selfId, messages } = batch;
  const first = messages[0];
  const cfg = pluginCtx.configProvider(groupId);
  const { contents, imageUrls } = await prepareBatchContents(
    pluginCtx,
    cfg,
    groupId,
    selfId,
    messages,
  );
  const review = toReviewMessages(messages, contents);

  await runChatTurn(pluginCtx, {
    source: "cooldown",
    target: createChatTarget(selfId, first.userId, groupId),
    cfg,
    event: first.event,
    authEvents: messages.map((m) => m.event),
    targetMessage: mergedTargetMessage(
      review,
      first,
      first.event.sender?.role || "member",
    ),
    reviewMessages: review,
    structuredInputs: toStructuredInputs(messages, contents),
    pendingImageUrls: imageUrls,
  });
}

/** 群里互动多时延迟回复，到期后合并处理 */
export async function runDynamicDelayBatch(
  pluginCtx: ChatPluginContext,
  batch: DynamicDelayBatch,
): Promise<void> {
  const { groupId, selfId, messages } = batch;
  pluginCtx.ctx.logger.info(
    `[DynamicDelay] group ${groupId} processes ${messages.length} delayed messages`,
  );
  pluginCtx.rateLimiter.clearGroupInteractions(groupId);

  const first = messages[0];
  const cfg = pluginCtx.configProvider(groupId);
  const { contents, imageUrls } = await prepareBatchContents(
    pluginCtx,
    cfg,
    groupId,
    selfId,
    messages,
  );
  const review = toReviewMessages(messages, contents);
  await runChatTurn(pluginCtx, {
    source: "dynamic-delay",
    target: createChatTarget(selfId, first.userId, groupId),
    cfg,
    event: first.event,
    authEvents: messages.map((m) => m.event),
    targetMessage: mergedTargetMessage(review, first, "member"),
    reviewMessages: review,
    structuredInputs: toStructuredInputs(messages, contents),
    pendingImageUrls: imageUrls,
  });
}

/** 会话忙时排队的触发消息，轮到时合并成一轮 */
export async function runQueuedMessages(
  pluginCtx: ChatPluginContext,
  groupSessionId: string,
  selfId: string,
): Promise<void> {
  const { ctx, queueManager } = pluginCtx;
  try {
    const queue = queueManager.getQueue(groupSessionId);
    if (!queue || queue.length === 0) return;

    const groupId = String(groupSessionId.split(":")[1] ?? "").trim();
    if (!groupId) return;
    ctx.logger.info(
      `[Queue] group ${groupSessionId} batch ${queue.length} messages`,
    );

    const cfg = pluginCtx.configProvider(groupId);
    const pendingMessages = queue.map((item) =>
      toPendingGroupMessage(item.event, messageText(ctx, item.event)),
    );
    const prepared = await prepareBatchContents(
      pluginCtx,
      cfg,
      groupId,
      selfId,
      pendingMessages,
    );
    const contents: string[] = [];
    const structuredInputs = pendingMessages.flatMap((message, index) => {
      const content = prepared.contents[index] ?? "";
      if (!content) return [];
      contents.push(content);
      return [
        buildStructuredUserInputFromEvent(
          message.event,
          content,
          message.timestamp,
        ),
      ];
    });

    queueManager.clearQueue(groupSessionId);
    if (contents.length === 0) return;

    const firstEvent = queue[0].event;
    const userId = eventUserId(firstEvent);
    await runChatTurn(pluginCtx, {
      source: "queued-message",
      target: createChatTarget(selfId, userId, groupId),
      cfg,
      event: firstEvent,
      authEvents: queue.map((item) => item.event),
      targetMessage: {
        userName: senderName(firstEvent, String(firstEvent.user_id)),
        userId,
        userRole: firstEvent.sender?.role || "member",
        content: contents.join("\n"),
        messageId: firstEvent.message_id,
        timestamp: Date.now(),
      },
      structuredInputs,
      pendingImageUrls: prepared.imageUrls,
    });
    ctx.logger.info(`[Queue] group ${groupSessionId} done`);
  } catch (err) {
    ctx.logger.error(err);
  }
}

function messageText(ctx: MiokuContext, event: MessageEvent): string {
  let text = "";
  try {
    text = ctx.text(event) || "";
  } catch {
    // 消息段异常时按空文本处理
  }
  if (!text.trim() && ctx.mentionedBots(event).length > 0) {
    text = "[@you with no text]";
  }
  const extras: string[] = [];
  for (const seg of event.message ?? []) {
    if (seg.type === "record") extras.push("[User sent a voice message]");
    else if (seg.type === "video") extras.push("[User sent a video]");
  }
  return [text, ...extras].filter(Boolean).join(" ");
}
