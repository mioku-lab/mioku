import type { AIInstance, Logger } from "mioku";
import * as path from "node:path";
import type { ChatDatabase } from "../db";
import type { ChatConfig } from "../types";
import { InjectionCache, hashText } from "./cache";
import { MemoryExtractor } from "./extract";
import { normalizeMemoryKind } from "./kinds";
import { Recall, formatProfile, formatRecallHits } from "./recall";
import { renderMemoryBlock } from "./render";
import { MemoryStore } from "./store";
import { UserMemoryBridge } from "./user-memory";
import { buildMemoryExport } from "./portable/export";
import { parseMemoryImport } from "./portable/parse";
import type {
  MemoryExport,
  MemoryImportResult,
  MemoryTransferFormat,
  PortableMemoryProfile,
} from "./portable/types";
import type {
  MemberProfile,
  MemoryConfig,
  MemoryItem,
  MemoryStatus,
  UserMemoryApi,
  UserMemoryItem,
} from "./types";
import { MemoryIndex } from "./vector";
import type { VectorServiceApi } from "mioku-service-vector";

function clampImportance(value: unknown, fallback = 3): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(5, Math.max(1, Math.round(parsed)));
}

export interface MemoryModel {
  instance: AIInstance;
  model: string;
}

export interface MemoryEngineDeps {
  db: ChatDatabase;
  dataDir: string;
  getConfig(groupId?: string): ChatConfig;
  /** 按角色取模型；工作模型缺失时调用方退回主模型 */
  getModel(role: "working" | "main"): MemoryModel | undefined;
  /** 向量服务；未安装时记忆退化为「轮廓 + 关键词」 */
  getVectors(): VectorServiceApi | undefined;
  /** agent 插件的用户记忆接口；未安装时用本插件存储 */
  getAgentMemory(): UserMemoryApi | undefined;
  /** 群记忆变化后清掉 agent 的注入缓存 */
  clearAgentCache?(): void;
  logger: Logger;
}

export interface BuildMemoryContextInput {
  groupId?: string;
  /** 平台适配器，用于拼接用户记忆的隔离键 */
  adapter?: string;
  sessionId: string;
  userId: string;
  userName: string;
  /** 本轮要回的消息正文，作为检索 query */
  query: string;
}

/** 暴露给其它插件的最小接口（agent 通过插件运行时状态取用） */
export interface ChatMemoryApi {
  listGroups(): Array<{ groupId: string; groupName?: string; items: number }>;
  recallContext(input: {
    group: string;
    query: string;
    days?: number;
    limit?: number;
  }): Promise<string>;
  memberProfile(input: { group: string; who: string }): Promise<string>;
  forget(input: { group: string; memoryId: number }): Promise<boolean>;
  /** 供 agent 在用户记忆变化后清掉注入缓存 */
  clearCache(): void;
  exportMemories(format?: MemoryTransferFormat): MemoryExport;
  importMemories(input: {
    content: string;
    groupId?: string;
  }): Promise<MemoryImportResult>;
}

/** 群聊记忆引擎 */
export class MemoryEngine {
  private readonly store: MemoryStore;
  private readonly index: MemoryIndex;
  private readonly extractor: MemoryExtractor;
  private readonly recall: Recall;
  private readonly cache: InjectionCache;
  private readonly userMemory: UserMemoryBridge;
  private pruneTimer: NodeJS.Timeout | null = null;
  private injected = 0;

  constructor(private readonly deps: MemoryEngineDeps) {
    this.store = new MemoryStore(path.join(deps.dataDir, "memory.db"));
    this.index = new MemoryIndex(deps.getVectors(), deps.logger);
    this.cache = new InjectionCache(deps.getConfig().memory.cacheTtlMs);
    this.extractor = new MemoryExtractor({
      store: this.store,
      index: this.index,
      getConfig: deps.getConfig,
      getModel: () => this.modelFor(),
      getMemberMessages: (groupId, userId, limit) =>
        deps.db
          .getMessagesByUser(userId, `group:${groupId}`, limit)
          .map((message) => ({
            content: message.content,
            timestamp: message.timestamp,
          }))
          // 数据库里是新→旧，提示词按时间正序更好读
          .reverse(),
      logger: deps.logger,
      onChanged: (groupId) => this.invalidateGroup(groupId),
    });
    this.recall = new Recall({
      db: deps.db,
      store: this.store,
      index: this.index,
      getConfig: deps.getConfig,
      logger: deps.logger,
    });
    this.userMemory = new UserMemoryBridge({
      store: this.store,
      index: this.index,
      cache: this.cache,
      getConfig: deps.getConfig,
      getAgentMemory: deps.getAgentMemory,
      logger: deps.logger,
    });
  }

  async init(): Promise<void> {
    await this.index.ensure();
    this.extractor.start();
    this.pruneTimer = setInterval(
      () => this.prune(),
      60 * 60_000,
    );
    this.prune();
  }

  private modelFor(): MemoryModel | undefined {
    // 抽取用哪个角色由配置决定；工作模型缺失时调用方自己会退回主模型
    const role = this.deps.getConfig().memory.extractModel === "main" ? "main" : "working";
    return this.deps.getModel(role);
  }

  /** 群消息入库缓冲；原文入向量是可选档位（C） */
  observeMessage(input: {
    groupId: string;
    userId: string;
    userName: string;
    content: string;
    messageId?: string;
    timestamp: number;
  }): void {
    const cfg = this.deps.getConfig(input.groupId).memory;
    if (!cfg.enabled) return;
    this.extractor.observe(input);

    if (!cfg.indexMessages) return;
    const content = input.content.trim();
    if (content.length < Math.max(2, cfg.indexMessageMinChars)) return;
    void this.index.indexMessage({
      groupId: input.groupId,
      userId: input.userId,
      userName: input.userName,
      content,
      messageId: input.messageId,
      timestamp: input.timestamp,
    });
  }

  /**
   * 组装本轮的记忆注入块。任何异常或超时都返回空串——记忆不值得挡住回复。
   */
  async buildContext(input: BuildMemoryContextInput): Promise<string> {
    const { groupId, query } = input;
    if (!query.trim()) return "";
    const cfg = this.deps.getConfig(groupId).memory;
    if (!cfg.enabled) return "";

    const scopeKey = groupId
      ? groupId
      : this.userMemory.scopeOf(input.adapter, input.userId);
    const key = `${groupId ? `g:${groupId}` : `u:${scopeKey}`}|${input.userId}|${input.adapter ?? ""}|${hashText(query)}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const groupWork = groupId
      ? this.collectGroupBlock(groupId, input.userId, query, cfg)
      : Promise.resolve("");
    const userWork = cfg.userMemoryEnabled
      ? this.collectUserBlock(input, cfg, Boolean(groupId))
      : Promise.resolve("");
    const work = Promise.all([groupWork, userWork]).then((parts) =>
      parts.filter(Boolean).join("\n\n"),
    );

    const block = await withTimeout(
      work,
      Math.max(50, cfg.injectTimeoutMs),
      () => {
        this.deps.logger.debug("[memory] 检索超时，本轮不注入记忆");
        return "";
      },
    );

    if (block) this.injected += 1;
    this.cache.set(key, scopeKey, block);
    return block;
  }

  private async collectGroupBlock(
    groupId: string,
    userId: string,
    query: string,
    cfg: MemoryConfig,
  ): Promise<string> {
    const speakerProfile = cfg.profileEnabled
      ? this.store.getProfile(groupId, userId)
      : null;
    const hits = await this.index.searchItems(query, {
      groupId,
      topK: cfg.injectTopK,
      recencyHalfLifeMs: 14 * 24 * 60 * 60_000,
      minRelevance: cfg.minRelevance,
    });
    const items = [];
    for (const hit of hits) {
      const docId = String(hit.docId ?? "");
      const id = docId.startsWith("mem:") ? Number(docId.slice(4)) : 0;
      const item = id > 0 ? this.store.getItem(id) : null;
      if (item) items.push(item);
    }
    if (items.length === 0 && !speakerProfile) return "";
    return renderMemoryBlock(items, {
      maxChars: cfg.injectMaxChars,
      // 自动注入只给线索；原话留给 .记忆 搜索，避免模型背档案。
      includeQuote: false,
      compact: true,
      ...(speakerProfile ? { speakerProfile } : {}),
    });
  }

  private async collectUserBlock(
    input: BuildMemoryContextInput,
    cfg: MemoryConfig,
    inGroup: boolean,
  ): Promise<string> {
    const maxChars = inGroup
      ? Math.floor(cfg.injectMaxChars / 2)
      : cfg.injectMaxChars;
    if (maxChars <= 0) return "";
    return withTimeout(
      this.userMemory.context({
        adapter: input.adapter,
        userId: input.userId,
        query: input.query,
        limit: Math.max(
          1,
          inGroup ? Math.min(cfg.injectTopK, 5) : cfg.injectTopK,
        ),
        maxChars,
      }),
      Math.max(50, inGroup ? Math.floor(cfg.injectTimeoutMs / 2) : cfg.injectTimeoutMs),
      () => "",
    );
  }

  /** 模型主动写一条群记忆；相似条目会合并 */
  async rememberGroupMemory(input: {
    groupId: string;
    userId?: string;
    userName?: string;
    kind?: string;
    content: string;
    detail?: string;
    importance?: number;
  }): Promise<{ id: number; merged: boolean }> {
    const cfg = this.deps.getConfig(input.groupId).memory;
    if (!cfg.enabled) throw new Error("记忆功能未开启");
    const content = input.content.replace(/\s+/g, " ").trim().slice(0, 600);
    if (!content) throw new Error("记忆内容不能为空");
    const kind = normalizeMemoryKind(input.kind);
    const importance = clampImportance(input.importance);
    const detail = input.detail
      ? input.detail.replace(/\s+/g, " ").trim().slice(0, 240)
      : undefined;

    const exact = this.store.findItemId(
      input.groupId,
      content,
      input.userId,
    );
    if (exact !== null) {
      this.store.updateItem(exact, {
        importance,
        ...(detail ? { detail } : {}),
      });
      const updated = this.store.getItem(exact);
      if (updated?.id) {
        await this.index.syncItem({ ...updated, id: updated.id });
      }
      this.invalidateGroup(input.groupId);
      return { id: exact, merged: true };
    }

    try {
      const hits = await this.index.searchItems(content, {
        groupId: input.groupId,
        ...(input.userId ? { userId: input.userId } : {}),
        topK: 1,
      });
      const best = hits[0];
      const docId = String(best?.docId ?? "");
      const existingId = docId.startsWith("mem:") ? Number(docId.slice(4)) : 0;
      const similarity = best ? Number(best.denseScore ?? 0) : 0;
      if (existingId > 0 && similarity >= 0.9) {
        const current = this.store.getItem(existingId);
        if (
          current &&
          current.groupId === input.groupId &&
          (current.userId ?? "") === (input.userId ?? "")
        ) {
          this.store.updateItem(existingId, {
            content:
              content.length > current.content.length
                ? content
                : current.content,
            detail:
              detail && detail.length > (current.detail?.length ?? 0)
                ? detail
                : current.detail,
            importance: Math.max(current.importance, importance),
          });
          const updated = this.store.getItem(existingId);
          if (updated?.id) {
            await this.index.syncItem({ ...updated, id: updated.id });
          }
          this.invalidateGroup(input.groupId);
          return { id: existingId, merged: true };
        }
      }
    } catch (error) {
      this.deps.logger.debug(`[memory] 相似记忆合并失败：${error}`);
    }

    const now = Date.now();
    const id = this.store.insertItem({
      groupId: input.groupId,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.userName ? { userName: input.userName } : {}),
      kind,
      content,
      ...(detail ? { detail } : {}),
      importance,
      confidence: 1,
      sourceMessageIds: [],
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    const stored = this.store.getItem(id);
    if (stored?.id) {
      await this.index.syncItem({ ...stored, id: stored.id });
    }
    const removed = this.store.trimGroup(
      input.groupId,
      cfg.maxItemsPerGroup,
    );
    if (removed.length > 0) await this.index.removeItems(removed);
    this.invalidateGroup(input.groupId);
    return { id, merged: false };
  }

  /** 模型主动修改一条群记忆 */
  async updateGroupMemory(input: {
    groupId: string;
    id: number;
    content?: string;
    detail?: string;
    kind?: string;
    importance?: number;
  }): Promise<boolean> {
    const item = this.store.getItem(input.id);
    if (!item || item.groupId !== input.groupId) return false;
    const patch: Partial<
      Pick<MemoryItem, "content" | "detail" | "kind" | "importance">
    > = {};
    if (input.content !== undefined) {
      const content = input.content.replace(/\s+/g, " ").trim().slice(0, 600);
      if (!content) throw new Error("记忆内容不能为空");
      patch.content = content;
    }
    if (input.detail !== undefined) {
      patch.detail = input.detail.replace(/\s+/g, " ").trim().slice(0, 240);
    }
    if (input.kind !== undefined) patch.kind = normalizeMemoryKind(input.kind);
    if (input.importance !== undefined) {
      patch.importance = clampImportance(input.importance, item.importance);
    }
    if (Object.keys(patch).length === 0) return true;
    this.store.updateItem(input.id, patch);
    const updated = this.store.getItem(input.id);
    if (updated?.id) {
      await this.index.syncItem({ ...updated, id: updated.id });
    }
    this.invalidateGroup(input.groupId);
    return true;
  }

  listGroupMemories(input: {
    groupId: string;
    userId?: string;
    limit?: number;
  }): MemoryItem[] {
    return this.store.listItems(input.groupId, {
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
  }

  /** 用群名片/昵称/user_id 找到成员 */
  resolveGroupMember(
    groupId: string,
    who: string,
  ): { userId?: string; userName?: string } | null {
    const value = who.trim();
    if (!value) return null;
    const direct = this.store.getProfile(groupId, value);
    if (direct) return { userId: direct.userId, userName: direct.name || value };
    const profiles = this.store.listProfiles(groupId, 300);
    const byName = profiles.find(
      (profile) => profile.name === value || profile.aliases.includes(value),
    );
    if (byName) {
      return { userId: byName.userId, userName: byName.name || value };
    }
    const items = this.store.listItems(groupId, { limit: 500 });
    const byItem = items.find(
      (item) => item.userId === value || item.userName === value,
    );
    if (byItem?.userId) {
      return { userId: byItem.userId, userName: byItem.userName || value };
    }
    return null;
  }

  async rememberUserMemory(input: {
    adapter?: string;
    userId: string;
    userName?: string;
    text: string;
    kind?: string;
    importance?: number;
    sourceSessionId?: string;
  }): Promise<{ id: number; merged: boolean }> {
    return this.userMemory.remember(input);
  }

  async updateUserMemory(input: {
    adapter?: string;
    userId: string;
    id: number;
    text?: string;
    kind?: string;
    importance?: number;
  }): Promise<boolean> {
    return this.userMemory.update(input);
  }

  async forgetUserMemory(input: {
    adapter?: string;
    userId: string;
    id: number;
  }): Promise<boolean> {
    return this.userMemory.forget(input);
  }

  listUserMemories(input: {
    adapter?: string;
    userId: string;
    limit?: number;
  }): UserMemoryItem[] {
    return this.userMemory.list(input);
  }

  async recallUserMemory(input: {
    adapter?: string;
    userId: string;
    query: string;
    limit?: number;
  }): Promise<UserMemoryItem[]> {
    return this.userMemory.recall(input);
  }

  /** 模型可调用的资料查找 */
  async recallGroupContext(input: {
    groupId: string;
    sessionId: string;
    query: string;
    days?: number;
    userId?: string;
    /** 用名字/id 限定某个成员 */
    who?: string;
    /** 只搜原子记忆，不混入画像/话题/原文（.记忆 搜索 用） */
    onlyMemories?: boolean;
    /** 先字面匹配，没有字面命中再走语义兜底（.记忆 搜索 用） */
    literalFirst?: boolean;
  }): Promise<string> {
    const cfg = this.deps.getConfig(input.groupId).memory;
    const userId = input.userId ?? (input.who
      ? (await this.recall.findProfile(input.groupId, input.who)).profile?.userId
      : undefined);
    const hits = await this.recall.search({
      query: input.query,
      groupId: input.groupId,
      sessionId: input.sessionId,
      days: Math.max(1, input.days ?? cfg.contextLookbackDays),
      limit: Math.max(3, cfg.injectTopK),
      ...(userId ? { userId } : {}),
      ...(input.onlyMemories ? { sources: ["memory"] } : {}),
      ...(input.literalFirst ? { literalFirst: true } : {}),
      minRelevance: cfg.minRelevance,
    });
    if (hits.length === 0) return "";

    const lines = [formatRecallHits(hits, 8)];
    // D 档：命中记忆时把原话一并给出来，模型不必猜
    const quotes: string[] = [];
    for (const hit of hits.filter((item) => item.source === "memory").slice(0, 2)) {
      if (!hit.memoryId) continue;
      quotes.push(...this.expandSources(hit.memoryId));
    }
    if (quotes.length > 0) {
      lines.push(`原文：\n${quotes.slice(0, 4).join("\n")}`);
    }
    return lines.join("\n\n");
  }

  async profileOfMember(input: { groupId: string; who: string }): Promise<string> {
    const { profile, memories } = await this.recall.findProfile(
      input.groupId,
      input.who,
    );
    if (!profile) return "";
    return formatProfile(profile, memories);
  }

  /** 命中记忆的原话回查，供 recall 工具补充细节 */
  expandSources(memoryId: number): string[] {
    const item = this.store.getItem(memoryId);
    if (!item) return [];
    const cfg = this.deps.getConfig(item.groupId).memory;
    return this.recall
      .expandSources(item, cfg.sourceTracebackLimit)
      .map((message) => `[${message.speaker} #${message.messageId}] ${message.text}`);
  }

  status(): MemoryStatus {
    return this.recall.status({
      enabled: this.deps.getConfig().memory.enabled,
      vectorReady: this.index.ready,
      buffered: this.extractor.buffered,
      bufferGroups: this.extractor.bufferGroups,
      injected: this.injected,
      cacheEntries: this.cache.size,
      lastExtractAt: this.extractor.lastRunAt(),
      lastError: this.extractor.error(),
    });
  }

  /** 强制抽取某个群（也用于验证抽取流水线） */
  async flush(groupId: string): Promise<void> {
    await this.extractor.flushGroup(groupId);
  }

  async forgetItem(groupId: string, memoryId: number): Promise<boolean> {
    const item = this.store.getItem(memoryId);
    if (!item || item.groupId !== groupId) return false;
    this.store.removeItems([memoryId]);
    await this.index.removeItems([memoryId]);
    this.invalidateGroup(groupId);
    return true;
  }

  async clearGroup(groupId: string): Promise<number> {
    const ids = this.store.clearGroup(groupId);
    await this.index.clearGroup(groupId);
    await this.index.dropGroupMessages(groupId);
    this.invalidateGroup(groupId);
    return ids.length;
  }

  exportMemories(format: MemoryTransferFormat = "mioku"): MemoryExport {
    return buildMemoryExport(
      format,
      this.store.listAllItems(),
      this.store.listAllProfiles(),
    );
  }

  async importMemories(input: {
    content: string;
    groupId?: string;
  }): Promise<MemoryImportResult> {
    const parsed = parseMemoryImport(input.content);
    const targetGroup = input.groupId?.trim() || undefined;
    const now = Date.now();
    const items: MemoryItem[] = [];
    const profiles: MemberProfile[] = [];
    const groups = new Set<string>();
    const seen = new Set<string>();
    let skipped = parsed.skipped;
    let invalid = parsed.invalid;
    let missingGroup = 0;
    let profileCount = 0;

    for (const candidate of parsed.items) {
      const groupId = candidate.groupId?.trim() || targetGroup;
      if (!groupId) {
        missingGroup += 1;
        continue;
      }
      const content = candidate.content.trim();
      if (!content) {
        invalid += 1;
        continue;
      }
      const userId = candidate.userId?.trim() || undefined;
      const dedupeKey = `${groupId}\u0000${userId ?? ""}\u0000${content}`;
      if (seen.has(dedupeKey)) {
        skipped += 1;
        continue;
      }
      if (this.store.findItemId(groupId, content, userId) !== null) {
        skipped += 1;
        continue;
      }
      seen.add(dedupeKey);
      groups.add(groupId);
      items.push({
        groupId,
        ...(userId ? { userId } : {}),
        ...(candidate.userName ? { userName: candidate.userName } : {}),
        kind: candidate.kind,
        content,
        ...(candidate.detail ? { detail: candidate.detail } : {}),
        ...(candidate.quote ? { quote: candidate.quote } : {}),
        importance: candidate.importance,
        confidence: candidate.confidence,
        sourceMessageIds: candidate.sourceMessageIds,
        ...(candidate.windowStartAt !== undefined
          ? { windowStartAt: candidate.windowStartAt }
          : {}),
        ...(candidate.windowEndAt !== undefined
          ? { windowEndAt: candidate.windowEndAt }
          : {}),
        active: true,
        createdAt: candidate.createdAt || now,
        updatedAt: now,
      });
    }

    const ids = this.store.insertItems(items);
    if (ids.length > 0) {
      const inserted = items
        .map((item, index) => ({ ...item, id: ids[index] ?? 0 }))
        .filter((item) => item.id > 0);
      await this.index.syncItems(inserted);
    }

    for (const candidate of parsed.profiles) {
      const groupId = candidate.groupId?.trim() || targetGroup;
      if (!groupId) {
        missingGroup += 1;
        continue;
      }
      const existing = this.store.getProfile(groupId, candidate.userId);
      const profile = mergeProfile(existing, candidate, groupId, now);
      this.store.upsertProfile(profile);
      profiles.push(profile);
      groups.add(groupId);
      profileCount += 1;
    }
    if (profiles.length > 0) {
      await this.index.syncProfiles(profiles);
    }
    for (const groupId of groups) this.invalidateGroup(groupId);
    if (ids.length > 0) {
      this.deps.logger.info(
        `[memory] 导入记忆 ${ids.length} 条，跳过 ${skipped} 条，缺少群号 ${missingGroup} 条`,
      );
    }
    return {
      added: ids.length,
      skipped,
      invalid,
      missingGroup,
      profiles: profileCount,
    };
  }

  async reindex(): Promise<string> {
    return this.index.reindex();
  }

  private invalidateGroup(groupId: string): void {
    this.cache.invalidateGroup(groupId);
    this.clearAgentCache();
  }

  private clearAgentCache(): void {
    try {
      this.deps.clearAgentCache?.();
    } catch (error) {
      this.deps.logger.debug(`[memory] 清理 agent 注入缓存失败：${error}`);
    }
  }

  private prune(): void {
    try {
      const cfg = this.deps.getConfig().memory;
      const now = Date.now();
      const itemCutoff =
        now - Math.max(1, cfg.retentionMonths) * 30 * 24 * 60 * 60_000;
      const removedIds = this.store.deleteItemsOlderThan(itemCutoff);
      if (removedIds.length > 0) {
        void this.index.removeItems(removedIds);
        this.cache.clear();
        this.clearAgentCache();
        this.deps.logger.info(
          `[memory] 清理过期记忆 ${removedIds.length} 条（保留 ${cfg.retentionMonths} 个月）`,
        );
      }
      const profiles = this.store.deleteProfilesUpdatedBefore(itemCutoff);
      if (profiles > 0) {
        this.deps.logger.info(`[memory] 清理过期群员轮廓 ${profiles} 个`);
      }
      this.store.pruneWindowsBefore(itemCutoff);
      if (cfg.indexMessages) {
        const messageCutoff =
          now - Math.max(1, cfg.indexMessageRetentionDays) * 24 * 60 * 60_000;
        const groups = this.deps.db.listGroups(200).map((group) => group.groupId);
        void this.index.pruneMessages(groups, messageCutoff);
      }
    } catch (error) {
      this.deps.logger.warn(`[memory] 定期清理失败：${error}`);
    }
  }

  // ---- ChatMemoryApi：给 agent 之类的插件用 ----

  /** 供其它插件取用的稳定接口（不要直接用 MemoryEngine 内部方法） */
  readonly api: ChatMemoryApi = {
    listGroups: () => this.listGroups(),
    recallContext: (input) => this.apiRecallContext(input),
    memberProfile: (input) => this.apiMemberProfile(input),
    forget: (input) => this.apiForget(input),
    clearCache: () => this.cache.clear(),
    exportMemories: (format) => this.exportMemories(format),
    importMemories: (input) => this.importMemories(input),
  };

  listGroups(): Array<{ groupId: string; groupName?: string; items: number }> {
    return this.deps.db.listGroups(50).map((group) => ({
      groupId: group.groupId,
      ...(group.groupName ? { groupName: group.groupName } : {}),
      items: this.store.countItems(group.groupId),
    }));
  }

  async apiRecallContext(input: {
    group: string;
    query: string;
    days?: number;
    limit?: number;
  }): Promise<string> {
    const groupId = this.resolveGroup(input.group);
    if (!groupId) return "";
    return this.recallGroupContext({
      groupId,
      sessionId: `group:${groupId}`,
      query: input.query,
      ...(input.days ? { days: input.days } : {}),
    });
  }

  async apiMemberProfile(input: { group: string; who: string }): Promise<string> {
    const groupId = this.resolveGroup(input.group);
    if (!groupId) return "";
    return this.profileOfMember({ groupId, who: input.who });
  }

  async apiForget(input: { group: string; memoryId: number }): Promise<boolean> {
    const groupId = this.resolveGroup(input.group);
    if (!groupId) return false;
    return this.forgetItem(groupId, input.memoryId);
  }

  /** 允许用群号或群名指定 */
  private resolveGroup(input: string): string | undefined {
    const value = input.trim();
    if (!value) return undefined;
    const groups = this.deps.db.listGroups(200);
    const exact = groups.find((group) => group.groupId === value);
    if (exact) return exact.groupId;
    const byName = groups.find(
      (group) => group.groupName && group.groupName.includes(value),
    );
    return byName?.groupId;
  }

  dispose(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.extractor.stop();
    this.cache.clear();
    this.store.close();
  }
}

function mergeList(left: string[], right: string[]): string[] {
  return Array.from(
    new Set([...left, ...right].map((item) => item.trim()).filter(Boolean)),
  );
}

function mergeNote(left: string, right: string): string {
  const existing = left.trim();
  const incoming = right.trim();
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (existing.includes(incoming)) return existing;
  return `${existing}\n${incoming}`;
}

function mergeProfile(
  existing: MemberProfile | null,
  incoming: PortableMemoryProfile,
  groupId: string,
  now: number,
): MemberProfile {
  if (!existing) {
    return {
      groupId,
      userId: incoming.userId,
      name: incoming.name,
      aliases: incoming.aliases,
      traits: incoming.traits,
      habits: incoming.habits,
      topics: incoming.topics,
      relations: incoming.relations,
      note: incoming.note,
      messagesSeen: incoming.messagesSeen,
      profileSeen: incoming.profileSeen,
      createdAt: incoming.createdAt || now,
      updatedAt: now,
    };
  }
  return {
    groupId,
    userId: existing.userId,
    name: existing.name || incoming.name,
    aliases: mergeList(existing.aliases, incoming.aliases),
    traits: mergeList(existing.traits, incoming.traits),
    habits: mergeList(existing.habits, incoming.habits),
    topics: mergeList(existing.topics, incoming.topics),
    relations: mergeList(existing.relations, incoming.relations),
    note: mergeNote(existing.note, incoming.note),
    messagesSeen: Math.max(existing.messagesSeen, incoming.messagesSeen),
    profileSeen: Math.max(existing.profileSeen, incoming.profileSeen),
    createdAt: existing.createdAt,
    updatedAt: now,
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(onTimeout());
    }, timeoutMs);
    promise
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(onTimeout());
      });
  });
}
