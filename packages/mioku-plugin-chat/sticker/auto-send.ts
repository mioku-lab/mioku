import type { Bot, Logger, MiokuContext } from "mioku";
import type {
  ChatConfig,
  ChatConfigProvider,
  ChatMessage,
  ChatResult,
  ChatTarget,
  ChatTurnEvent,
  ReplyContextType,
  TargetMessage,
  ToolContext,
} from "../types";
import type { ChatDatabase } from "../db";
import type { EmojiAgent } from "../humanize";
import type { GroupStructuredHistoryManager } from "../manage/group-structured-history";
import { sendStickerToTarget } from "../core/send/emoji";
import { isRecord } from "../utils/record";

const MAX_GENERATION_ENTRIES = 1000;

export interface StickerAutoSendInput {
  target: ChatTarget;
  cfg: ChatConfig;
  event?: ChatTurnEvent;
  result: ChatResult;
  toolCtx: Pick<ToolContext, "mediaSent">;
  live: boolean;
  replyType: ReplyContextType;
  botNickname: string;
  history: ChatMessage[];
  targetMessage: TargetMessage;
  turnToken: number;
}

interface PendingSticker {
  timer: ReturnType<typeof setTimeout>;
  generation: number;
}

interface StickerAutoSendDeps {
  ctx: MiokuContext;
  logger: Logger;
  getConfig: ChatConfigProvider;
  emojiAgent: EmojiAgent;
  db: ChatDatabase;
  groupStructuredHistory: GroupStructuredHistoryManager;
  isCommandText?: (text: string) => boolean;
}

function clampProbability(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(1, Math.max(0, num));
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export class StickerAutoSendManager {
  private readonly pending = new Map<string, PendingSticker>();
  private readonly generations = new Map<string, number>();
  private readonly lastSentAt = new Map<string, number>();
  private readonly scheduledResults = new WeakSet<object>();
  private disposed = false;

  constructor(private readonly deps: StickerAutoSendDeps) {}

  cancel(sessionId: string): void {
    this.bumpGeneration(sessionId);
    this.clearPending(sessionId);
  }

  beginTurn(sessionId: string): number {
    this.cancel(sessionId);
    return this.generationOf(sessionId);
  }

  async afterReply(input: StickerAutoSendInput): Promise<void> {
    if (this.disposed) return;
    if (!input.live || input.replyType === "notice") return;
    if (this.generationOf(input.target.sessionId) !== input.turnToken) return;
    const cfg = input.cfg;
    const auto = cfg.emoji?.autoSend;
    if (!cfg.emoji?.enabled || !auto?.enabled) return;
    if (input.toolCtx.mediaSent) return;
    if (this.hasSentMediaTool(input.result)) return;

    const text = input.result.messages.join("\n").trim();
    if (!text) return;
    const minChars = clampNumber(auto.minChars, 1, 200, 3);
    if (text.replace(/\s+/g, "").length < minChars) return;
    if (auto.intentGate && this.shouldSkipIntent(text, input.event)) return;

    const probability = clampProbability(auto.probability);
    if (probability <= 0 || Math.random() >= probability) return;
    const cooldownMs = clampNumber(auto.cooldownMs, 0, 3_600_000, 20_000);
    if (this.isCoolingDown(input.target.sessionId, cooldownMs)) return;
    if (this.scheduledResults.has(input.result)) return;
    this.scheduledResults.add(input.result);

    const sessionId = input.target.sessionId;
    const pick = await this.deps.emojiAgent.selectForPassiveReply(
      text,
      {
        sessionId,
        botNickname: input.botNickname,
        chatHistory: input.history,
        targetMessage: input.targetMessage,
      },
      cfg,
    );
    if (!pick?.success || !pick.emojiPath) return;
    if (this.disposed) return;
    if (this.generationOf(sessionId) !== input.turnToken) return;

    this.schedule(sessionId, input.turnToken, {
      target: input.target,
      event: input.event,
      result: input.result,
      toolCtx: input.toolCtx,
      path: pick.emojiPath,
      label: pick.emojiLabel ?? "表情包",
      delayMs: clampNumber(auto.delayMs, 0, 60_000, 5_000),
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    this.generations.clear();
    this.lastSentAt.clear();
  }

  private schedule(
    sessionId: string,
    generation: number,
    input: {
      target: ChatTarget;
      event?: ChatTurnEvent;
      result: ChatResult;
      toolCtx: Pick<ToolContext, "mediaSent">;
      path: string;
      label: string;
      delayMs: number;
    },
  ): void {
    this.clearPending(sessionId);
    const timer = setTimeout(() => {
      this.pending.delete(sessionId);
      void this.send(sessionId, generation, input).catch((error) => {
        this.deps.logger.warn(`[sticker-auto] 发送表情失败：${error}`);
      });
    }, input.delayMs);
    this.pending.set(sessionId, { timer, generation });
  }

  private async send(
    sessionId: string,
    generation: number,
    input: {
      target: ChatTarget;
      event?: ChatTurnEvent;
      result: ChatResult;
      toolCtx: Pick<ToolContext, "mediaSent">;
      path: string;
      label: string;
    },
  ): Promise<void> {
    if (this.disposed) return;
    if (this.generationOf(sessionId) !== generation) return;

    const cfg = this.deps.getConfig(input.target.groupId);
    const auto = cfg.emoji?.autoSend;
    if (!cfg.emoji?.enabled || !auto?.enabled) return;
    if (input.toolCtx.mediaSent) return;
    const cooldownMs = clampNumber(auto.cooldownMs, 0, 3_600_000, 20_000);
    if (this.isCoolingDown(sessionId, cooldownMs)) return;

    const bot =
      (input.target.selfId ? this.deps.ctx.pickBot(input.target.selfId) : undefined) ??
      input.event?.bot;
    if (!bot) {
      this.deps.logger.warn("[sticker-auto] 找不到可用 bot，跳过发送");
      return;
    }

    const target = input.target.groupId
      ? ({ type: "group", group_id: input.target.groupId } as const)
      : ({ type: "private", user_id: input.target.userId } as const);
    // 与 send_sticker 工具共用动画表情发送与回退
    const sent = await sendStickerToTarget(
      this.deps.ctx,
      bot,
      target,
      input.path,
    );
    if (!sent) return;
    this.markSent(sessionId);
    try {
      this.recordSentSticker(input.target, cfg, bot, input.label);
    } catch (error) {
      this.deps.logger.warn(`[sticker-auto] 写入表情消息失败：${error}`);
    }
    this.deps.logger.debug(`[sticker-auto] 已发送表情：${input.path}`);
  }

  private recordSentSticker(
    target: ChatTarget,
    cfg: ChatConfig,
    bot: Bot,
    label: string,
  ): void {
    if (!target.groupId) return;
    const content = `[已发送表情包：${label.trim() || "表情包"}]`;
    this.deps.db.saveMessage({
      sessionId: target.sessionId,
      role: "assistant",
      content,
      userId: String(bot.bot_id),
      userName: cfg.nicknames[0] || bot.nickname || "Miku",
      userRole: "member",
      groupId: target.groupId,
      timestamp: Date.now(),
    });
    this.deps.groupStructuredHistory.append(
      target.sessionId,
      [{ role: "assistant", content }],
      cfg.groupStructuredHistoryTtlMs,
    );
  }

  private clearPending(sessionId: string): void {
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(sessionId);
  }

  private generationOf(sessionId: string): number {
    return this.generations.get(sessionId) ?? 0;
  }

  private bumpGeneration(sessionId: string): void {
    const next = this.generationOf(sessionId) + 1;
    this.generations.delete(sessionId);
    this.generations.set(sessionId, next);
    if (this.generations.size <= MAX_GENERATION_ENTRIES) return;
    for (const key of this.generations.keys()) {
      if (key === sessionId) continue;
      this.generations.delete(key);
      if (this.generations.size <= MAX_GENERATION_ENTRIES / 2) break;
    }
  }

  private markSent(sessionId: string): void {
    this.lastSentAt.delete(sessionId);
    this.lastSentAt.set(sessionId, Date.now());
    if (this.lastSentAt.size <= MAX_GENERATION_ENTRIES) return;
    for (const key of this.lastSentAt.keys()) {
      if (key === sessionId) continue;
      this.lastSentAt.delete(key);
      if (this.lastSentAt.size <= MAX_GENERATION_ENTRIES / 2) break;
    }
  }

  private isCoolingDown(sessionId: string, cooldownMs: number): boolean {
    if (cooldownMs <= 0) return false;
    const last = this.lastSentAt.get(sessionId);
    return last !== undefined && Date.now() - last < cooldownMs;
  }

  private hasSentMediaTool(result: ChatResult): boolean {
    return result.toolCalls.some((call) => {
      if (!/send_(?:sticker|face|meme|image|file)$/.test(call.name)) {
        return false;
      }
      if (isRecord(call.result)) {
        if (call.result.error || call.result.success === false) return false;
      }
      if (
        typeof call.result === "string" &&
        /^(?:发送失败|生成失败|未找到|缺少|失败|错误|没有可用候选|编号无效|当前上下文不支持|表情包功能已关闭)/.test(
          call.result,
        )
      ) {
        return false;
      }
      return true;
    });
  }

  private shouldSkipIntent(text: string, event?: ChatTurnEvent): boolean {
    const raw = event?.raw_message || event?.message?.text() || "";
    if (raw && this.deps.isCommandText?.(raw)) return true;
    if (/^\s*[/!！/#]/.test(text)) return true;
    if (!/[\p{L}\p{N}]/u.test(text)) return true;
    const seriousPatterns = [
      /^(?:很|非常|实在)?(?:抱歉|对不起)[，,。.!！\s]/,
      /^(?:请提供|需要更多)(?:信息|详情|上下文|参数)/,
      /(?:发生|出现|遇到)(?:了)?(?:错误|异常)/,
      /(?:请求|连接|下载|上传|调用|执行|验证|认证)(?:发生)?(?:失败|错误|异常)/,
      /(?:无法|不能)(?:完成|执行|访问|连接|处理|读取|提供)/,
      /\b(?:traceback|exception|error\s*[:：]|http\s*[45]\d\d)\b/i,
    ];
    return seriousPatterns.some((pattern) => pattern.test(text));
  }
}
