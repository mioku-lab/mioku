import type { Logger } from "mioku";
import type { ChatConfig } from "../types";
import type { InjectionCache } from "./cache";
import {
  agentKindToMemory,
  memoryKindToAgent,
  normalizeMemoryKind,
} from "./kinds";
import { renderUserMemoryBlock } from "./render";
import type { MemoryStore } from "./store";
import type {
  MemoryItem,
  UserMemoryApi,
  UserMemoryItem,
} from "./types";
import type { MemoryIndex } from "./vector";

const USER_SCOPE_PREFIX = "user:";

export interface UserMemoryBridgeDeps {
  store: MemoryStore;
  index: MemoryIndex;
  cache: InjectionCache;
  getConfig(groupId?: string): ChatConfig;
  getAgentMemory(): UserMemoryApi | undefined;
  logger: Logger;
}

function clampImportance(value: unknown, fallback = 3): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(5, Math.max(1, Math.round(parsed)));
}

function cleanText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function toUserItem(item: MemoryItem): UserMemoryItem {
  return {
    id: item.id ?? 0,
    text: item.content,
    kind: item.kind,
    tags: [],
    importance: item.importance,
    updatedAt: item.updatedAt,
  };
}

function mergeUserItems(
  primary: UserMemoryItem[],
  secondary: UserMemoryItem[],
  limit: number,
  sortByTime = false,
): UserMemoryItem[] {
  const seen = new Set<string>();
  const merged: UserMemoryItem[] = [];
  for (const item of [...primary, ...secondary]) {
    const key = item.text.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  if (sortByTime) {
    merged.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return merged.slice(0, limit);
}

/**
 * 用户长期记忆桥：agent 插件在时共用它的私聊记忆，不在时落到本插件库里。
 */
export class UserMemoryBridge {
  constructor(private readonly deps: UserMemoryBridgeDeps) {}

  scopeOf(adapter: string | undefined, userId: string): string {
    return `${USER_SCOPE_PREFIX}${adapter || "unknown"}:${userId}`;
  }

  private get agent(): UserMemoryApi | undefined {
    return this.deps.getAgentMemory();
  }

  private fromAgent(items: UserMemoryItem[]): UserMemoryItem[] {
    return items
      .filter((item) => Number(item.id) > 0)
      .map((item) => ({
        ...item,
        kind: agentKindToMemory(item.kind),
      }));
  }

  async recall(input: {
    adapter?: string;
    userId: string;
    query: string;
    limit?: number;
  }): Promise<UserMemoryItem[]> {
    const query = input.query.trim();
    if (!query) return [];
    const limit = Math.max(1, Math.min(input.limit ?? 8, 50));
    const scope = this.scopeOf(input.adapter, input.userId);
    const hasOwn = this.deps.store.countItems(scope) > 0;
    const agent = this.agent;
    if (agent) {
      try {
        const hits = this.fromAgent(await agent.recallUser({ ...input, limit }));
        if (hasOwn) {
          const own = await this.ownRecall(input.adapter, input.userId, query, limit);
          return mergeUserItems(hits, own, limit);
        }
        if (hits.length > 0) return hits;
      } catch (error) {
        this.deps.logger.debug(`[memory] agent 用户记忆检索失败：${error}`);
      }
    }
    return this.ownRecall(input.adapter, input.userId, query, limit);
  }

  private async ownRecall(
    adapter: string | undefined,
    userId: string,
    query: string,
    limit: number,
  ): Promise<UserMemoryItem[]> {
    const scope = this.scopeOf(adapter, userId);
    const cfg = this.deps.getConfig().memory;
    try {
      const hits = await this.deps.index.searchItems(query, {
        groupId: scope,
        topK: limit,
        recencyHalfLifeMs: 30 * 24 * 60 * 60_000,
        minRelevance: cfg.minRelevance,
      });
      const items: UserMemoryItem[] = [];
      for (const hit of hits) {
        const docId = String(hit.docId ?? "");
        const id = docId.startsWith("mem:") ? Number(docId.slice(4)) : 0;
        const item = id > 0 ? this.deps.store.getItem(id) : null;
        if (item && item.groupId === scope) items.push(toUserItem(item));
      }
      if (items.length > 0) return items.slice(0, limit);
    } catch (error) {
      this.deps.logger.debug(`[memory] 用户记忆检索失败：${error}`);
    }
    const keywords = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (keywords.length === 0) return [];
    return this.deps.store
      .listItems(scope, { limit: 500 })
      .filter((item) => {
        const content = item.content.toLowerCase();
        return keywords.some((keyword) => content.includes(keyword));
      })
      .slice(0, limit)
      .map(toUserItem);
  }

  list(input: {
    adapter?: string;
    userId: string;
    limit?: number;
  }): UserMemoryItem[] {
    const limit = Math.max(1, Math.min(input.limit ?? 30, 200));
    const scope = this.scopeOf(input.adapter, input.userId);
    const own = this.deps.store
      .listItems(scope, { limit })
      .map(toUserItem);
    const agent = this.agent;
    if (agent) {
      try {
        const items = this.fromAgent(agent.listUser({ ...input, limit }));
        if (own.length > 0) {
          return mergeUserItems(items, own, limit, true);
        }
        if (items.length > 0) return items;
      } catch (error) {
        this.deps.logger.debug(`[memory] agent 用户记忆读取失败：${error}`);
      }
    }
    return own;
  }

  async remember(input: {
    adapter?: string;
    userId: string;
    userName?: string;
    text: string;
    kind?: string;
    importance?: number;
    sourceSessionId?: string;
  }): Promise<{ id: number; merged: boolean }> {
    const content = cleanText(input.text, 600);
    if (!content) throw new Error("记忆内容不能为空");
    const kind = normalizeMemoryKind(input.kind);
    const importance = clampImportance(input.importance);
    const agent = this.agent;
    if (agent) {
      try {
        return await agent.rememberUser({
          adapter: input.adapter,
          userId: input.userId,
          text: content,
          kind: memoryKindToAgent(kind),
          importance,
          ...(input.sourceSessionId
            ? { sourceSessionId: input.sourceSessionId }
            : {}),
        });
      } catch (error) {
        this.deps.logger.debug(`[memory] agent 用户记忆写入失败：${error}`);
      }
    }
    return this.ownRemember({
      adapter: input.adapter,
      userId: input.userId,
      userName: input.userName,
      content,
      kind,
      importance,
    });
  }

  private async ownRemember(input: {
    adapter?: string;
    userId: string;
    userName?: string;
    content: string;
    kind: ReturnType<typeof normalizeMemoryKind>;
    importance: number;
  }): Promise<{ id: number; merged: boolean }> {
    const scope = this.scopeOf(input.adapter, input.userId);
    const existing = this.deps.store.findItemId(
      scope,
      input.content,
      input.userId,
    );
    if (existing !== null) {
      this.deps.store.updateItem(existing, {
        importance: input.importance,
        ...(input.userName ? { userName: input.userName } : {}),
      });
      const updated = this.deps.store.getItem(existing);
      if (updated?.id) await this.deps.index.syncItem({ ...updated, id: updated.id });
      this.invalidate(scope);
      return { id: existing, merged: true };
    }
    const now = Date.now();
    const id = this.deps.store.insertItem({
      groupId: scope,
      userId: input.userId,
      ...(input.userName ? { userName: input.userName } : {}),
      kind: input.kind,
      content: input.content,
      importance: input.importance,
      confidence: 1,
      sourceMessageIds: [],
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    const stored = this.deps.store.getItem(id);
    if (stored?.id) await this.deps.index.syncItem({ ...stored, id: stored.id });
    const cfg = this.deps.getConfig().memory;
    const max = Math.min(2000, Math.max(100, cfg.maxItemsPerGroup));
    const removed = this.deps.store.trimGroup(scope, max);
    if (removed.length > 0) await this.deps.index.removeItems(removed);
    this.invalidate(scope);
    return { id, merged: false };
  }

  async update(input: {
    adapter?: string;
    userId: string;
    id: number;
    text?: string;
    kind?: string;
    importance?: number;
  }): Promise<boolean> {
    const agent = this.agent;
    if (agent) {
      try {
        const ok = await agent.updateUser({
          adapter: input.adapter,
          userId: input.userId,
          id: input.id,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.kind !== undefined
            ? { kind: memoryKindToAgent(normalizeMemoryKind(input.kind)) }
            : {}),
          ...(input.importance !== undefined
            ? { importance: input.importance }
            : {}),
        });
        if (ok) return true;
      } catch (error) {
        this.deps.logger.debug(`[memory] agent 用户记忆修改失败：${error}`);
      }
    }
    return this.ownUpdate(input);
  }

  private async ownUpdate(input: {
    adapter?: string;
    userId: string;
    id: number;
    text?: string;
    kind?: string;
    importance?: number;
  }): Promise<boolean> {
    const scope = this.scopeOf(input.adapter, input.userId);
    const item = this.deps.store.getItem(input.id);
    if (!item || item.groupId !== scope) return false;
    const patch: Partial<
      Pick<MemoryItem, "content" | "kind" | "importance">
    > = {};
    if (input.text !== undefined) {
      const content = cleanText(input.text, 600);
      if (!content) throw new Error("记忆内容不能为空");
      patch.content = content;
    }
    if (input.kind !== undefined) patch.kind = normalizeMemoryKind(input.kind);
    if (input.importance !== undefined) {
      patch.importance = clampImportance(input.importance, item.importance);
    }
    if (Object.keys(patch).length === 0) return true;
    this.deps.store.updateItem(input.id, patch);
    const updated = this.deps.store.getItem(input.id);
    if (updated?.id) await this.deps.index.syncItem({ ...updated, id: updated.id });
    this.invalidate(scope);
    return true;
  }

  async forget(input: {
    adapter?: string;
    userId: string;
    id: number;
  }): Promise<boolean> {
    const agent = this.agent;
    if (agent) {
      try {
        if (await agent.forgetUser(input)) return true;
      } catch (error) {
        this.deps.logger.debug(`[memory] agent 用户记忆删除失败：${error}`);
      }
    }
    const scope = this.scopeOf(input.adapter, input.userId);
    const item = this.deps.store.getItem(input.id);
    if (!item || item.groupId !== scope) return false;
    this.deps.store.removeItems([input.id]);
    await this.deps.index.removeItems([input.id]);
    this.invalidate(scope);
    return true;
  }

  async context(input: {
    adapter?: string;
    userId: string;
    query: string;
    limit: number;
    maxChars: number;
  }): Promise<string> {
    if (!this.deps.getConfig().memory.userMemoryEnabled) return "";
    if (!input.userId || input.maxChars <= 0) return "";
    const items = await this.recall(input);
    if (items.length === 0) return "";
    return renderUserMemoryBlock(items, input.maxChars);
  }

  private invalidate(_scope: string): void {
    // 用户记忆也会注入群聊上下文，直接清掉全部注入缓存最稳妥
    this.deps.cache.clear();
  }
}
