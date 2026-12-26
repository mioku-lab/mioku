import type {
  ChatConfig,
  ChatConfigProvider,
  TargetMessage,
} from "../../types";
import type { ChatPluginContext } from "../../context";
import { createChatTarget } from "../turn/target";
import { runChatTurn } from "../turn/run-turn";
import { loadChatHistory } from "../history/group-history";
import { buildGroupSituation } from "../group/situation";
import { isGroupAllowed } from "../../utils/trigger";

const TICK_MS = 15_000;
const RETRY_MS = 60_000;
const TOPIC_WINDOW_MS = 2 * 60 * 60_000;

interface ProactiveGroupRuntime {
  selfId?: string;
  nextDueAt?: number;
  lastProactiveAt?: number;
  consecutiveUnanswered: number;
  humanVersion: number;
}

interface ProactiveManagerDeps {
  getPluginCtx: () => ChatPluginContext;
  configProvider: ChatConfigProvider;
}

function parseMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function parseQuietRange(range: string): [number, number] | null {
  const [startText, endText] = String(range || "").split("-");
  if (!startText || !endText) return null;
  const start = parseMinutes(startText);
  const end = parseMinutes(endText);
  if (start === null || end === null || start === end) return null;
  return [start, end];
}

/** 当前是否处于免打扰区间；区间支持跨午夜。 */
export function isInQuietHours(
  range: string,
  date: Date = new Date(),
): boolean {
  const parsed = parseQuietRange(range);
  if (!parsed) return false;
  const [start, end] = parsed;
  const minutes = date.getHours() * 60 + date.getMinutes();
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

function quietHoursEnd(range: string, now: number): number {
  const parsed = parseQuietRange(range);
  if (!parsed) return now;
  const end = parsed[1];
  const date = new Date(now);
  const currentMinutes = date.getHours() * 60 + date.getMinutes();
  let delta = end - currentMinutes;
  if (delta <= 0) delta += 24 * 60;
  return now + delta * 60_000;
}

function randomDelayMs(config: ChatConfig["proactive"]): number {
  const min = config.minIdleMinutes * 60_000;
  const max = Math.max(min, config.maxIdleMinutes * 60_000);
  return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * 群聊主动消息调度。定时器只负责提醒，真正触发时重新读取配置、现场和限制；
 * 发送仍复用 runChatTurn，所以历史、记忆、工具、限流和入库不会绕开。
 * 指定群聊优先于全局开关：选了群就只在该群生效。
 */
export class ProactiveManager {
  private readonly groups = new Map<string, ProactiveGroupRuntime>();
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private ticking = false;
  private loadedGroups = false;

  constructor(private readonly deps: ProactiveManagerDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onRuntimeReady(): void {
    if (this.disposed || this.loadedGroups) return;
    this.loadedGroups = true;
    const { db, ctx } = this.deps.getPluginCtx();
    for (const group of db.listGroups(200)) {
      const state = db.getProactiveState(group.groupId);
      this.ensureGroup(group.groupId, state?.selfId);
    }
    ctx.logger.debug(
      `[proactive] scheduled ${this.groups.size} known group(s) after runtime ready`,
    );
  }

  onHumanActivity(groupId: string, selfId?: string): void {
    if (this.disposed) return;
    const runtime = this.ensureGroup(groupId, selfId);
    if (selfId) runtime.selfId = selfId;
    runtime.humanVersion += 1;
    if (runtime.consecutiveUnanswered > 0) {
      runtime.consecutiveUnanswered = 0;
      this.persist(groupId);
    }
    this.schedule(groupId, runtime);
  }

  onBotSpoke(groupId: string, selfId?: string): void {
    if (this.disposed) return;
    const runtime = this.ensureGroup(groupId, selfId);
    if (selfId) runtime.selfId = selfId;
    this.schedule(groupId, runtime);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.groups.clear();
  }

  private ensureGroup(groupId: string, selfId?: string): ProactiveGroupRuntime {
    let runtime = this.groups.get(groupId);
    if (!runtime) {
      const state = this.deps.getPluginCtx().db.getProactiveState(groupId);
      runtime = {
        selfId: selfId ?? state?.selfId,
        lastProactiveAt: state?.lastProactiveAt,
        consecutiveUnanswered: state?.consecutiveUnanswered ?? 0,
        humanVersion: 0,
        nextDueAt: undefined,
      };
      this.groups.set(groupId, runtime);
    }
    if (selfId) runtime.selfId = selfId;
    return runtime;
  }

  private persist(groupId: string): void {
    const runtime = this.groups.get(groupId);
    if (!runtime) return;
    this.deps.getPluginCtx().db.saveProactiveState({
      groupId,
      selfId: runtime.selfId,
      lastProactiveAt: runtime.lastProactiveAt,
      consecutiveUnanswered: runtime.consecutiveUnanswered,
      updatedAt: Date.now(),
    });
  }

  private configOf(groupId: string): ChatConfig {
    return this.deps.configProvider(groupId);
  }

  private isEnabledForGroup(groupId: string, config: ChatConfig): boolean {
    const proactive = config.proactive;
    if (!isGroupAllowed(groupId, config)) return false;
    return proactive.groups.length > 0
      ? proactive.groups.includes(groupId)
      : proactive.enabled;
  }

  private schedule(groupId: string, runtime: ProactiveGroupRuntime): void {
    if (this.disposed) return;
    const config = this.configOf(groupId);
    if (!this.isEnabledForGroup(groupId, config) || !runtime.selfId) {
      runtime.nextDueAt = undefined;
      return;
    }
    runtime.nextDueAt = Date.now() + randomDelayMs(config.proactive);
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      for (const [groupId, runtime] of this.groups) {
        if (this.disposed) break;
        const config = this.configOf(groupId);
        if (!this.isEnabledForGroup(groupId, config) || !runtime.selfId) {
          runtime.nextDueAt = undefined;
          continue;
        }
        if (runtime.nextDueAt === undefined) {
          runtime.nextDueAt = now + randomDelayMs(config.proactive);
          continue;
        }
        if (runtime.nextDueAt > now) continue;
        await this.maybeRun(groupId, runtime, config);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async maybeRun(
    groupId: string,
    runtime: ProactiveGroupRuntime,
    config: ChatConfig,
  ): Promise<void> {
    const pluginCtx = this.deps.getPluginCtx();
    const { ctx, db, sessionTurnScheduler, cooldownManager } = pluginCtx;
    const now = Date.now();
    const sessionId = `group:${groupId}`;
    const selfId = runtime.selfId;
    if (!selfId || !ctx.pickBot(selfId)) {
      runtime.nextDueAt = now + RETRY_MS;
      return;
    }

    if (isInQuietHours(config.proactive.quietHours, new Date(now))) {
      runtime.nextDueAt =
        quietHoursEnd(config.proactive.quietHours, now) +
        randomDelayMs(config.proactive);
      return;
    }
    if (
      sessionTurnScheduler.isBusy(sessionId) ||
      cooldownManager.isInCooldown(sessionId) ||
      pluginCtx.queueProcessor.isInDynamicDelay(sessionId) ||
      pluginCtx.queueManager.getQueueLength(sessionId) > 0
    ) {
      runtime.nextDueAt = now + RETRY_MS;
      return;
    }

    const history = await loadChatHistory(
      ctx,
      db,
      createChatTarget(selfId, "", groupId),
      config.historyCount,
    );
    const lookbackMs = Math.max(
      TOPIC_WINDOW_MS,
      config.proactive.maxIdleMinutes * 60_000 + 30 * 60_000,
    );
    const situation = buildGroupSituation({
      history,
      selfId,
      botNicknames: config.nicknames || [],
      questionTtlMs: lookbackMs,
      now,
    });

    const lastHumanAt = situation.lastHumanAt;
    const lastBotAt = situation.lastBotAt;
    const minIdleMs = config.proactive.minIdleMinutes * 60_000;
    if (lastHumanAt && now - lastHumanAt < minIdleMs) {
      runtime.nextDueAt =
        lastHumanAt + minIdleMs + randomDelayMs(config.proactive);
      return;
    }
    if (lastBotAt && now - lastBotAt < minIdleMs) {
      runtime.nextDueAt =
        lastBotAt + minIdleMs + randomDelayMs(config.proactive);
      return;
    }

    if (
      runtime.lastProactiveAt &&
      lastHumanAt &&
      lastHumanAt > runtime.lastProactiveAt &&
      runtime.consecutiveUnanswered > 0
    ) {
      runtime.consecutiveUnanswered = 0;
      this.persist(groupId);
    }
    if (runtime.consecutiveUnanswered >= config.proactive.maxUnanswered) {
      runtime.nextDueAt = undefined;
      return;
    }

    const recentTopic = lastHumanAt && now - lastHumanAt <= lookbackMs;
    if (situation.openQuestions.length === 0 && !recentTopic) {
      runtime.nextDueAt = now + randomDelayMs(config.proactive);
      return;
    }

    const focusText =
      situation.openQuestions.at(-1)?.content ||
      history
        .filter((message) => message.role === "user")
        .slice(-3)
        .map((message) => `${message.userName || ""}: ${message.content}`)
        .join("\n");
    const targetMessage: TargetMessage = {
      userName: "",
      userId: "",
      userRole: "member",
      content: "",
      timestamp: now,
    };
    const versionAtStart = runtime.humanVersion;
    if (
      sessionTurnScheduler.isBusy(sessionId) ||
      cooldownManager.isInCooldown(sessionId)
    ) {
      runtime.nextDueAt = now + RETRY_MS;
      return;
    }
    const target = createChatTarget(selfId, "", groupId);
    let result: Awaited<ReturnType<typeof runChatTurn>>;
    try {
      result = await sessionTurnScheduler.run(sessionId, "proactive", () =>
        runChatTurn(pluginCtx, {
          source: "proactive",
          target,
          cfg: config,
          targetMessage,
          memoryQuery: focusText,
          beforeSend: () => {
            if (this.disposed) return false;
            const latest = this.configOf(groupId);
            return (
              runtime.humanVersion === versionAtStart &&
              this.isEnabledForGroup(groupId, latest) &&
              !isInQuietHours(latest.proactive.quietHours, new Date())
            );
          },
        }),
      );
    } catch (err) {
      ctx.logger.warn(`[proactive] group ${groupId} turn failed: ${err}`);
      runtime.nextDueAt = now + RETRY_MS;
      return;
    }

    if (!result || result.suppressed) {
      runtime.nextDueAt = now + randomDelayMs(config.proactive);
      return;
    }
    if (result.messages.length > 0 || result.toolCalls.length > 0) {
      runtime.lastProactiveAt = Date.now();
      runtime.consecutiveUnanswered += 1;
      this.persist(groupId);
    }
    if (runtime.consecutiveUnanswered >= config.proactive.maxUnanswered) {
      runtime.nextDueAt = undefined;
    } else {
      runtime.nextDueAt = Date.now() + randomDelayMs(config.proactive);
    }
  }
}
