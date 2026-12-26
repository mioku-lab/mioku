import type { Logger } from "mioku";
import type { VectorServiceApi } from "mioku-service-vector";
import { scanStickerEntries } from "./scan";
import type {
  StickerEntry,
  StickerFilter,
  StickerSearchOptions,
  StickerSearchResult,
} from "./types";

const COLLECTION = "chat.stickers";
const REFRESH_MS = 15_000;

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

export function normalizeStickerId(value: string): string {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^(?:data\/chat\/)?meme\//i, "");
}

export function selectionKeyFromStickerId(value: string): string {
  const id = normalizeStickerId(value);
  const folder = id.split("/").slice(0, -1).join("/");
  const packFolder = folder.split("/").pop() ?? "";
  return packFolder.startsWith("pack-") ? packFolder : folder;
}

function splitQuery(query: string): string[] {
  return query
    .split(/[\s,，。.、;；!！?？:：/\\|]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function fieldScore(field: string | undefined, query: string, tokens: string[]): number {
  if (!field) return 0;
  const normalized = normalizeText(field);
  if (!normalized) return 0;

  let score = 0;
  if (normalized === query) score += 3;
  else if (normalized.includes(query)) score += 1;
  for (const token of tokens) {
    if (token.length < 2) continue;
    if (normalized.includes(token)) score += 0.5;
  }
  return score;
}

function exactScore(entry: StickerEntry, query: string, tokens: string[]): number {
  const metadata = entry.metadata;
  const fields: Array<[string | undefined, number]> = metadata
    ? [
        [metadata.description, 8],
        [metadata.overlayText, 8],
        [metadata.label, 6],
        [metadata.category, 4],
        [(metadata.emotions ?? []).join(" "), 5],
        [(metadata.tags ?? []).join(" "), 5],
        [(metadata.scenes ?? []).join(" "), 6],
      ]
    : [[entry.name, 6]];
  return fields.reduce(
    (total, [field, weight]) => total + fieldScore(field, query, tokens) * weight,
    0,
  );
}

interface StickerLibraryOptions {
  root: string;
  vectors?: VectorServiceApi;
  logger: Logger;
}

export class StickerLibrary {
  private entries: StickerEntry[] = [];
  private loadedAt = 0;
  private signature = "";
  private indexedSignature = "";
  private indexTask: Promise<void> | undefined;
  private unsubscribeStatus: (() => void) | undefined;
  private disposed = false;

  constructor(private readonly options: StickerLibraryOptions) {}

  async init(): Promise<void> {
    this.refresh();
    this.watchVectorStatus();
    this.ensureVectorIndex();
    this.options.logger.info(
      `[sticker] 已加载 ${this.entries.length} 张表情（${this.vectors ? "优先向量检索" : "精确字符检索"}）`,
    );
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeStatus?.();
    this.unsubscribeStatus = undefined;
  }

  refresh(force = false): void {
    const now = Date.now();
    if (!force && now - this.loadedAt < REFRESH_MS) return;
    this.entries = scanStickerEntries(this.options.root);
    this.loadedAt = now;

    const signature = this.entries
      .map((entry) => `${entry.id}\u0001${entry.searchText}`)
      .join("\u0002");
    if (signature !== this.signature) {
      this.signature = signature;
      this.indexedSignature = "";
    }
    this.ensureVectorIndex();
  }

  getEntriesSync(): StickerEntry[] {
    this.refresh();
    return this.entries;
  }

  hasAny(filter: StickerFilter = {}): boolean {
    return this.filterEntries(this.getEntriesSync(), filter).length > 0;
  }

  filterEntries(entries: StickerEntry[], filter: StickerFilter): StickerEntry[] {
    const folders = new Set(
      (filter.folders ?? [])
        .map((item) => String(item).trim())
        .filter(Boolean),
    );
    const characters = (filter.characters ?? [])
      .map((item) => String(item).trim().toLowerCase())
      .filter(Boolean);
    const character = filter.character
      ? String(filter.character).trim().toLowerCase()
      : "";
    const stickers = new Set(
      (filter.stickers ?? []).map((item) => normalizeStickerId(String(item))),
    );
    const stickerFolderKeys = new Set(
      Array.from(stickers)
        .map((id) => selectionKeyFromStickerId(id))
        .filter(Boolean),
    );

    return entries.filter((entry) => {
      if (character && entry.character.toLowerCase() !== character) {
        return false;
      }
      if (folders.size > 0) {
        return folders.has(entry.selectionKey);
      }
      if (
        characters.length > 0 &&
        !characters.includes(entry.character.toLowerCase())
      ) {
        return false;
      }
      if (stickers.size > 0) {
        const exact = stickers.has(normalizeStickerId(entry.id));
        const byFolder = stickerFolderKeys.has(entry.selectionKey);
        if (!exact && !byFolder) return false;
      }
      return true;
    });
  }

  async search(
    query: string,
    options: StickerSearchOptions = {},
  ): Promise<StickerSearchResult[]> {
    this.refresh();
    const entries = this.filterEntries(this.entries, options);
    if (entries.length === 0) return [];

    const limit = Math.max(1, Math.min(options.limit ?? 5, 50));
    const normalizedQuery = normalizeText(query);
    if (!normalizedQuery) {
      return entries.slice(0, limit).map((entry) => ({ entry, score: 0 }));
    }

    if (this.canUseVector()) {
      const hits = await this.searchVector(normalizedQuery, entries, limit);
      if (hits.length > 0) return hits;
    }

    return this.searchExact(normalizedQuery, entries, limit);
  }

  private get vectors(): VectorServiceApi | undefined {
    return this.options.vectors;
  }

  private canUseVector(): boolean {
    const vectors = this.vectors;
    return Boolean(
      vectors &&
        vectors.status().ready &&
        this.indexedSignature === this.signature,
    );
  }

  private async searchVector(
    query: string,
    entries: StickerEntry[],
    limit: number,
  ): Promise<StickerSearchResult[]> {
    const vectors = this.vectors;
    if (!vectors) return [];
    try {
      const hits = await vectors.search({
        collection: COLLECTION,
        query,
        topK: Math.max(limit * 4, 20),
        mode: "hybrid",
        cache: false,
      });
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const results: StickerSearchResult[] = [];
      for (const hit of hits) {
        const entry = byId.get(hit.docId);
        if (!entry) continue;
        results.push({ entry, score: hit.score });
      }
      return results.slice(0, limit);
    } catch (error) {
      this.options.logger.warn(`[sticker] 向量检索失败，回退精确匹配：${error}`);
      return [];
    }
  }

  private searchExact(
    query: string,
    entries: StickerEntry[],
    limit: number,
  ): StickerSearchResult[] {
    const tokens = splitQuery(query);
    const results = entries
      .map((entry) => ({ entry, score: exactScore(entry, query, tokens) }))
      .filter((result) => result.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || a.entry.label.localeCompare(b.entry.label),
      );
    return results.slice(0, limit);
  }

  private watchVectorStatus(): void {
    if (!this.vectors) return;
    this.unsubscribeStatus = this.vectors.onStatus((state) => {
      if (state.ready) this.ensureVectorIndex();
    });
  }

  private ensureVectorIndex(): void {
    const vectors = this.vectors;
    if (!vectors || this.disposed) return;
    if (!vectors.status().ready) return;
    if (this.indexTask) return;
    if (this.indexedSignature === this.signature) return;

    const entries = this.entries;
    const signature = this.signature;
    if (entries.length === 0) {
      this.indexedSignature = signature;
      return;
    }

    this.indexTask = (async () => {
      await vectors.ensureCollection(COLLECTION, {
        metadata: { app: "chat", kind: "sticker" },
      });
      const result = await vectors.upsertMany(
        entries.map((entry) => ({
          collection: COLLECTION,
          docId: entry.id,
          content: entry.searchText || entry.name,
          metadata: {
            path: entry.id,
            character: entry.character,
            category: entry.metadata?.category ?? "",
          },
        })),
      );
      if (result.failed > 0) {
        this.options.logger.warn(
          `[sticker] 向量索引有 ${result.failed} 条失败`,
        );
      }
      this.indexedSignature = signature;
    })()
      .catch((error) => {
        this.options.logger.warn(`[sticker] 构建向量索引失败：${error}`);
      })
      .finally(() => {
        this.indexTask = undefined;
      });
  }
}
