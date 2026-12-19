import type { HistoryMessage } from "mioku";

export interface CachedHistoryMessage {
  message: HistoryMessage;
  timestamp: number;
}

interface CachedGroup {
  messages: CachedHistoryMessage[];
  limit: number;
  updatedAt: number;
}

/** 按群缓存最近拉到的平台历史，下一轮只补最新几条 */
export class GroupHistoryCache {
  private readonly groups = new Map<string, CachedGroup>();

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxGroups = 64,
  ) {}

  get(
    key: string,
  ): { messages: readonly CachedHistoryMessage[]; limit: number } | undefined {
    const entry = this.groups.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.groups.delete(key);
      return undefined;
    }
    this.groups.delete(key);
    this.groups.set(key, entry);
    return entry;
  }

  set(key: string, messages: CachedHistoryMessage[], limit: number): void {
    if (limit <= 0) return;
    this.groups.delete(key);
    this.groups.set(key, {
      messages: messages.slice(-limit),
      limit,
      updatedAt: Date.now(),
    });
    while (this.groups.size > this.maxGroups) {
      const oldest = this.groups.keys().next().value;
      if (oldest === undefined) break;
      this.groups.delete(oldest);
    }
  }

  clear(): void {
    this.groups.clear();
  }
}
