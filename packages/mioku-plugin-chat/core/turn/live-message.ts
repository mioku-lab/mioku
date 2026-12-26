import type { Bot, MessageEvent } from "mioku";
import type { ChatPluginContext, ChatRuntimeState } from "../../context";
import type { QuoteInfo, TargetMessage } from "../../types";
import { getQuotedContent, type QuotedContent } from "../../utils/quote";
import { toOptionalId } from "../../utils/record";
import { getEventImages } from "../media/segment";
import { eventUserId, senderName, senderTitle } from "../../utils/sender";
import { imageTagsForMain } from "./image-content";
import { buildEventContent, describeQuotedImage } from "./message-content";
import { createChatTarget } from "./target";
import { runChatTurn } from "./run-turn";

/** 真实群聊/私聊消息触发的一轮回复 */
export async function processChat(
  pluginCtx: ChatPluginContext,
  e: MessageEvent,
  runtimeState: ChatRuntimeState,
  replyBot?: Bot,
): Promise<void> {
  const { ctx } = pluginCtx;
  const groupId =
    e.message_type === "group" ? toOptionalId(e.group_id) : undefined;
  const userId = eventUserId(e);
  const selfId = String(replyBot?.bot_id ?? e.self_id);
  const cfg = await pluginCtx.getConfig(groupId);
  const target = createChatTarget(selfId, userId, groupId);

  if (runtimeState.isRateLimitBlocked()) return;

  try {
    const quoted = await getQuotedContent(e, ctx, selfId);
    const directImages = getEventImages(e);
    const imageUrls = directImages.map((image) => image.url);
    if (quoted?.imageUrl) imageUrls.push(quoted.imageUrl);

    // 引用图片的描述和拉历史并行
    const targetMessage = Promise.all([
      describeQuotedImage(
        pluginCtx,
        cfg,
        quoted?.imageUrl,
        quoted?.imageHash,
        target,
      ),
      imageTagsForMain(pluginCtx, cfg, target, directImages, "message-image"),
    ]).then(([imageNote, imageTags]) =>
      buildTargetMessage(pluginCtx, e, quoted, imageNote, imageTags, selfId),
    );

    await runChatTurn(pluginCtx, {
      source: "message",
      target,
      cfg,
      event: e,
      targetMessage,
      pendingImageUrls: imageUrls,
    });
  } catch (err) {
    ctx.logger.error(`Chat processing failed: ${err}`);
  }
}

function buildTargetMessage(
  pluginCtx: ChatPluginContext,
  e: MessageEvent,
  quoted: QuotedContent | null,
  imageNote: string | undefined,
  imageTags: string[],
  selfId: string,
): TargetMessage {
  const userId = eventUserId(e);
  let quote: QuoteInfo | undefined;

  if (quoted) {
    quote = {
      messageId: String(quoted.messageId ?? ""),
      senderName: quoted.senderName || undefined,
      senderId: quoted.senderId || undefined,
      content: quoted.content || undefined,
      fromBot: quoted.fromBot,
    };
  }

  return {
    userName: senderName(e, userId),
    userId,
    userRole: e.sender?.role || "member",
    userTitle: senderTitle(e.sender),
    content: buildEventContent(
      e,
      pluginCtx.ctx.text(e) || "",
      quoted,
      imageNote,
      imageTags,
      selfId,
    ),
    messageId: e.message_id,
    timestamp: Date.now(),
    quote,
  };
}
