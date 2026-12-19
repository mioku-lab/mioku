import type { Logger } from "mioku";
import type { ChatDatabase } from "../../db";
import { calculateImageHash, peekImageHash } from "../media/image-analyzer";

export interface HistoryImage {
  url?: string;
  hash?: string;
}

const MAX_BACKGROUND_LOOKUPS = 2;
const backgroundQueue: Array<() => Promise<void>> = [];
const scheduledUrls = new Set<string>();
let activeLookups = 0;

/** 历史图片的标签；没有缓存描述时立即降级为 [image]，哈希在后台补 */
export function historyImageTag(
  image: HistoryImage,
  db: ChatDatabase,
  log: Logger,
): string {
  const url = image.url?.trim() || undefined;
  if (url) {
    const exact = db.getImageByUrl(url);
    if (exact) return formatTag(exact.description);
  }

  let hash = image.hash?.trim().toLowerCase();
  if (!hash && url) {
    const known = peekImageHash(url);
    if (known === undefined) {
      scheduleHashLookup(url, db, log);
      return "[image]";
    }
    if (known === null) return "[image]";
    hash = known;
  }
  if (!hash) return "[image]";

  const byHash = db.getImageByHash(hash);
  if (!byHash) return "[image]";
  if (url && url !== byHash.url) {
    try {
      db.saveImage({ ...byHash, url });
    } catch (err) {
      log.debug(`[group-history] Failed to save image url mapping: ${err}`);
    }
  }
  return formatTag(byHash.description);
}

function formatTag(description: string): string {
  const text = description.trim();
  return text ? `[image:${text}]` : "[image]";
}

function scheduleHashLookup(url: string, db: ChatDatabase, log: Logger): void {
  if (scheduledUrls.has(url)) return;
  scheduledUrls.add(url);
  backgroundQueue.push(async () => {
    try {
      const hash = await calculateImageHash(url);
      if (!hash) return;
      const record = db.getImageByHash(hash);
      if (!record || record.url === url) return;
      db.saveImage({ ...record, url });
    } catch (err) {
      log.debug(`[group-history] Failed to resolve image hash: ${err}`);
    } finally {
      scheduledUrls.delete(url);
    }
  });
  pumpBackgroundQueue();
}

function pumpBackgroundQueue(): void {
  while (activeLookups < MAX_BACKGROUND_LOOKUPS && backgroundQueue.length > 0) {
    const task = backgroundQueue.shift();
    if (!task) return;
    activeLookups += 1;
    void task().finally(() => {
      activeLookups -= 1;
      pumpBackgroundQueue();
    });
  }
}

export function clearHistoryImageLookups(): void {
  backgroundQueue.length = 0;
  scheduledUrls.clear();
}
