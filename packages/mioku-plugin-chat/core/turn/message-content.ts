import type { MessageEvent } from "mioku";
import type { ChatPluginContext } from "../../context";
import type { ChatConfig, ChatTarget } from "../../types";
import { mainModelSupportsVision } from "../../utils/model";
import { getQuotedContent, type QuotedContent } from "../../utils/quote";
import { segAtTarget } from "../../utils/segment";
import { getEventImages, getSegmentUrl } from "../media/segment";
import { imageTagsForMain } from "./image-content";

const CARD_SEGMENT_TYPES = new Set(["xml", "json", "lightapp", "ark"]);
const SEGMENT_LABELS: Record<string, string> = {
  face: "表情",
  mface: "表情",
  record: "语音",
  video: "视频",
  file: "文件",
  forward: "合并转发",
  poke: "戳一戳",
};

export interface PreparedEventContent {
  content: string;
  quoted: QuotedContent | null;
  imageUrls: string[];
}

/** 触发消息或批处理消息转成模型可读的正文 */
export function buildEventContent(
  event: MessageEvent,
  text: string,
  quoted: QuotedContent | null,
  quotedImageNote: string | undefined,
  imageTags: string[],
  selfId: string,
): string {
  const quotePart = formatQuoteAnnotation(quoted, quotedImageNote);
  const atParts: string[] = [];
  const mediaParts: string[] = [];
  let imageIndex = 0;

  for (const seg of event.message ?? []) {
    if (seg.type === "at") {
      const target = formatAtTarget(segAtTarget(seg), selfId, event);
      if (target) atParts.push(target);
    } else if (seg.type === "image") {
      if (getSegmentUrl(seg)) {
        mediaParts.push(imageTags[imageIndex] ?? "[image]");
        imageIndex += 1;
      } else {
        mediaParts.push("[图片]");
      }
    } else if (seg.type !== "text" && seg.type !== "reply") {
      mediaParts.push(segmentLabel(seg.type));
    }
  }

  const hasPayload = Boolean(text.trim()) || mediaParts.length > 0;
  const bodyParts = [
    atParts.join(" "),
    text.trim(),
    ...mediaParts,
    hasPayload
      ? ""
      : emptyMessageMarker(Boolean(quoted), atParts.length > 0),
  ].filter(Boolean);

  return [quotePart, ...bodyParts].filter(Boolean).join(" ");
}

function formatQuoteAnnotation(
  quoted: QuotedContent | null,
  imageNote: string | undefined,
): string {
  if (!quoted) return "";
  const who = quoted.fromBot
    ? "你自己"
    : quoted.senderName || quoted.senderId || "某人";
  const idPart = quoted.messageId ? ` #${quoted.messageId}` : "";
  const quotedText = quoted.content || (quoted.imageUrl ? "[图片]" : "");
  const contentPart = quotedText ? `：${quotedText}` : "（没有文字内容）";
  const parts = [`[引用了 ${who} 的消息${idPart}${contentPart}]`];
  if (quoted.imageUrl) {
    parts.push(
      imageNote
        ? `[引用消息里的图片：${imageNote}]`
        : "[引用消息里有一张图片]",
    );
  }
  return parts.join(" ");
}

function formatAtTarget(
  uid: unknown,
  selfId: string,
  event: MessageEvent,
): string | null {
  const value = uid ? String(uid) : "";
  if (!value) return null;
  if (value === "all" || value === "everyone") return "@全体成员";
  if (value === selfId) {
    return `@${event.bot?.nickname || "你"}(${value})`;
  }
  return `@${value}`;
}

function segmentLabel(type: string): string {
  if (CARD_SEGMENT_TYPES.has(type)) return "[卡片消息]";
  return `[${SEGMENT_LABELS[type] ?? type}]`;
}

function emptyMessageMarker(hasQuote: boolean, hasAt: boolean): string {
  const kinds = [hasAt ? "@ 提及" : "", hasQuote ? "引用" : ""].filter(Boolean);
  if (kinds.length > 0) {
    return `[本条消息没有文字，只有${hasAt ? " " : ""}${kinds.join("和")}]`;
  }
  return "[本条消息没有文字或其他可识别内容]";
}

export async function prepareEventContent(
  pluginCtx: ChatPluginContext,
  cfg: ChatConfig,
  target: ChatTarget,
  event: MessageEvent,
  label: string,
): Promise<PreparedEventContent> {
  const quoted = await getQuotedContent(event, pluginCtx.ctx, target.selfId);
  const directImages = getEventImages(event);
  const imageUrls = directImages.map((image) => image.url);
  if (quoted?.imageUrl) imageUrls.push(quoted.imageUrl);

  const [quotedImageNote, imageTags] = await Promise.all([
    describeQuotedImage(
      pluginCtx,
      cfg,
      quoted?.imageUrl,
      quoted?.imageHash,
      target,
    ),
    imageTagsForMain(pluginCtx, cfg, target, directImages, label),
  ]);

  return {
    content: buildEventContent(
      event,
      pluginCtx.ctx.text(event) || "",
      quoted,
      quotedImageNote,
      imageTags,
      target.selfId,
    ),
    quoted,
    imageUrls,
  };
}

/** 主模型看不了图时，引用里的图片交给视觉模型描述（按内容哈希入库复用） */
export async function describeQuotedImage(
  pluginCtx: ChatPluginContext,
  cfg: ChatConfig,
  imageUrl: string | undefined,
  imageHash: string | undefined,
  target: ChatTarget,
): Promise<string | undefined> {
  if (
    !imageUrl ||
    mainModelSupportsVision(pluginCtx.aiService, cfg.model) ||
    !cfg.isMultimodal
  ) {
    return undefined;
  }
  const visionAI =
    pluginCtx.visionAIInstance ?? pluginCtx.aiService.getDefault();
  if (!visionAI) return undefined;

  try {
    const { processImage } = await import("../media/image-analyzer");
    const record = await processImage(
      visionAI,
      imageUrl,
      cfg.multimodalWorkingModel,
      pluginCtx.db,
      {
        hash: imageHash,
        runAIRequest: (request) =>
          pluginCtx.runWithRateLimitGuard(request, {
            userId: target.userId,
            groupId: target.groupId,
            label: "quoted-image",
            skipRetryOnRateLimit: true,
          }),
      },
    );
    return record?.description?.trim() || undefined;
  } catch (err) {
    pluginCtx.ctx.logger.error(
      `[chat-turn] Failed to describe quoted image: ${err}`,
    );
    return undefined;
  }
}
