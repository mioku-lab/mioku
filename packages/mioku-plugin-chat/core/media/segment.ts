import type { AIInstance, Bot, MessageEvent, PlatformId } from "mioku";
import type { ChatConfig } from "../../types";
import { segField, segImageHash, segTop, segUrl } from "../../utils/segment";
import {
  getSegmentSourceCandidates,
  type HistoryMediaProcessingOptions,
} from "./history-media";

export { getSegmentSourceCandidates };

/** 媒体摘要用到的工作模型 */
export function mediaModelsOf(
  config: ChatConfig,
): Pick<HistoryMediaProcessingOptions, "workingModel" | "multimodalWorkingModel"> {
  return {
    workingModel: config.workingModel || config.model,
    multimodalWorkingModel: config.multimodalWorkingModel || config.model,
  };
}

export function createMediaProcessingOptions(
  ai: AIInstance,
  config: ChatConfig,
  rest: Omit<
    HistoryMediaProcessingOptions,
    "ai" | "workingModel" | "multimodalWorkingModel"
  >,
): HistoryMediaProcessingOptions {
  return { ai, ...mediaModelsOf(config), ...rest };
}

export function getSegmentUrl(seg: unknown): string | null {
  const url = segUrl(seg)?.trim();
  return url || null;
}

export interface MessageImage {
  url: string;
  hash?: string;
}

/** 取出消息里的全部图片及平台自带 md5 */
export function getEventImages(event: MessageEvent): MessageImage[] {
  const images: MessageImage[] = [];
  for (const seg of event.message ?? []) {
    if (seg.type !== "image") continue;
    const url = getSegmentUrl(seg);
    if (!url) continue;
    const hash = segImageHash(seg);
    images.push(hash ? { url, hash } : { url });
  }
  return images;
}

/** 取出消息里的全部图片地址 */
export function getEventImageUrls(event: MessageEvent): string[] {
  return getEventImages(event).map((image) => image.url);
}

export async function getVideoSourceCandidatesFromMessage(
  bot: Bot | undefined,
  messageId: PlatformId | undefined,
): Promise<string[]> {
  if (messageId == null || !bot) return [];
  const result = await bot.getMessage(messageId);
  const segments: unknown = result?.message;
  if (!Array.isArray(segments)) return [];
  const candidates: string[] = [];
  for (const seg of segments) {
    if (segTop(seg, "type") !== "video") continue;
    candidates.push(...getSegmentSourceCandidates(seg));
  }
  return candidates;
}

export function getForwardId(seg: unknown): string {
  return String(segField(seg, "id") || "");
}

export function getCardData(seg: { data?: unknown }): string | null {
  const data = seg.data;
  if (!data) return null;
  return typeof data === "string" ? data : JSON.stringify(data);
}

export function isMediaAnalysisBlocked(
  config: ChatConfig,
  userId: string,
): boolean {
  return Boolean(config.mediaAnalysisBlacklistUsers?.includes(userId));
}
