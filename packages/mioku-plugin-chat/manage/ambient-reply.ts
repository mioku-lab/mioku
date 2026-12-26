import type { Logger, MessageEvent } from "mioku";
import type {
  ChatConfig,
  ChatConfigProvider,
  ChatTarget,
  TargetMessage,
} from "../types";
import type { ChatPluginContext } from "../context";
import { decideAmbientGate } from "../core/reply-gate";
import { prepareEventContent } from "../core/turn/message-content";
import { createChatTarget } from "../core/turn/target";
import { runChatTurn } from "../core/turn/run-turn";
import { isGroupAllowed } from "../utils/trigger";
import { senderName, senderTitle, eventUserId } from "../utils/sender";

const SETTLE_MS = 8_000;
const GATE_COOLDOWN_MS = 5 * 60_000;

interface PendingMessage {
  event: MessageEvent;
  text: string;
  userId: string;
  userName: string;
  messageId: string;
  timestamp: number;
}

interface AmbientCandidate {
  groupId: string;
  selfId: string;
  message: PendingMessage;
  version: number;
  timer: NodeJS.Timeout;
}

interface AmbientManagerDeps {
  getPluginCtx: () => ChatPluginContext;
  configProvider: ChatConfigProvider;
  logger: Logger;
}

/**
 * 非唤醒群消息的接话。默认关闭；启用后也只在群聊落定后询问工作模型，
 * 模型可以只输出 [NO_REPLY] 不回复。
 */
export class AmbientReplyManager {
  private readonly candidates = new Map<string, AmbientCandidate>();
  private readonly versions = new Map<string, number>();
  private readonly lastGateAt = new Map<string, number>();
  private disposed = false;

  constructor(private readonly deps: AmbientManagerDeps) {}

  onHumanActivity(groupId: string): void {
    this.versions.set(groupId, this.version(groupId) + 1);
    this.cancel(groupId);
  }

  onBotSpoke(groupId: string): void {
    this.cancel(groupId);
  }

  /** 一条没有直接叫机器人、也没有指向别人的群消息 */
  consider(input: {
    groupId: string;
    selfId: string;
    event: MessageEvent;
    text: string;
  }): void {
    if (this.disposed) return;
    const { groupId, selfId, event, text } = input;
    const trimmed = String(text || "").trim();
    if (!trimmed) return;

    const cfg = this.deps.configProvider(groupId);
    if (!this.isEnabledForGroup(groupId, cfg)) return;
    if (
      this.lastGateAt.get(groupId) !== undefined &&
      Date.now() - (this.lastGateAt.get(groupId) ?? 0) < GATE_COOLDOWN_MS
    ) {
      return;
    }
    const pluginCtx = this.deps.getPluginCtx();
    const sessionId = `group:${groupId}`;
    if (
      pluginCtx.sessionTurnScheduler.isBusy(sessionId) ||
      pluginCtx.cooldownManager.isInCooldown(sessionId) ||
      pluginCtx.queueProcessor.isInDynamicDelay(sessionId)
    ) {
      return;
    }

    const userId = eventUserId(event);
    const pending: PendingMessage = {
      event,
      text: trimmed,
      userId,
      userName: senderName(event, userId),
      messageId: String(event.message_id ?? ""),
      timestamp: Date.now(),
    };

    this.cancel(groupId);
    const candidate: AmbientCandidate = {
      groupId,
      selfId,
      message: pending,
      version: this.version(groupId),
      timer: setTimeout(() => void this.fire(groupId), SETTLE_MS),
    };
    this.candidates.set(groupId, candidate);
  }

  cancel(groupId: string): void {
    const candidate = this.candidates.get(groupId);
    if (!candidate) return;
    clearTimeout(candidate.timer);
    this.candidates.delete(groupId);
  }

  dispose(): void {
    this.disposed = true;
    for (const groupId of [...this.candidates.keys()]) this.cancel(groupId);
    this.versions.clear();
    this.lastGateAt.clear();
  }

  private version(groupId: string): number {
    return this.versions.get(groupId) ?? 0;
  }

  private isEnabledForGroup(groupId: string, cfg: ChatConfig): boolean {
    if (!isGroupAllowed(groupId, cfg)) return false;
    return cfg.ambient.groups.length > 0
      ? cfg.ambient.groups.includes(groupId)
      : cfg.ambient.enabled;
  }

  private async fire(groupId: string): Promise<void> {
    if (this.disposed) return;
    const candidate = this.candidates.get(groupId);
    if (!candidate) return;
    clearTimeout(candidate.timer);
    this.candidates.delete(groupId);

    const pluginCtx = this.deps.getPluginCtx();
    const { ctx, db, sessionTurnScheduler, cooldownManager, rateLimiter } =
      pluginCtx;
    const cfg = this.deps.configProvider(groupId);
    if (!this.isEnabledForGroup(groupId, cfg)) return;
    const sessionId = `group:${groupId}`;
    if (
      sessionTurnScheduler.isBusy(sessionId) ||
      cooldownManager.isInCooldown(sessionId) ||
      pluginCtx.queueProcessor.isInDynamicDelay(sessionId)
    ) {
      return;
    }
    if (candidate.version !== this.version(groupId)) return;
    if (!rateLimiter.canRunAIRequest(undefined, groupId)) return;

    const working = pluginCtx.getAIInstance("working");
    if (!working) return;
    const last = candidate.message;
    const history = db.getMessages(sessionId, 30);
    const sentAt = Date.now();
    this.lastGateAt.set(groupId, sentAt);
    const decision = await decideAmbientGate(working, this.deps.logger, {
      cfg,
      botNickname:
        cfg.nicknames[0] ||
        pluginCtx.ctx.pickBot(candidate.selfId)?.nickname ||
        "Bot",
      senderName: last.userName,
      text: last.text,
      messageId: last.messageId,
      history,
    });
    if (!decision.reply || this.disposed) return;
    if (candidate.version !== this.version(groupId)) return;

    const target = createChatTarget(candidate.selfId, last.userId, groupId);
    const prepared = await this.prepareTarget(pluginCtx, cfg, target, last);
    if (this.disposed || candidate.version !== this.version(groupId)) return;

    if (sessionTurnScheduler.isBusy(sessionId)) return;
    try {
      await sessionTurnScheduler.run(sessionId, "ambient", () =>
        runChatTurn(pluginCtx, {
          source: "ambient",
          target,
          cfg,
          event: last.event,
          authEvents: [last.event],
          targetMessage: prepared.targetMessage,
          pendingImageUrls: prepared.imageUrls,
          beforeSend: () => {
            if (this.disposed) return false;
            const latest = this.deps.configProvider(groupId);
            return (
              candidate.version === this.version(groupId) &&
              this.isEnabledForGroup(groupId, latest)
            );
          },
        }),
      );
    } catch (err) {
      ctx.logger.warn(`[ambient] group ${groupId} turn failed: ${err}`);
    }
  }

  private async prepareTarget(
    pluginCtx: ChatPluginContext,
    cfg: ChatConfig,
    target: ChatTarget,
    pending: PendingMessage,
  ): Promise<{ targetMessage: TargetMessage; imageUrls: string[] }> {
    let content = pending.text;
    let imageUrls: string[] = [];
    try {
      const prepared = await prepareEventContent(
        pluginCtx,
        cfg,
        target,
        pending.event,
        "ambient-image",
      );
      content = prepared.content || content;
      imageUrls = prepared.imageUrls;
    } catch (err) {
      this.deps.logger.debug(
        `[ambient] prepare content failed, fallback to text: ${err}`,
      );
    }
    return {
      targetMessage: {
        userName: pending.userName,
        userId: pending.userId,
        userRole: pending.event.sender?.role || "member",
        userTitle: senderTitle(pending.event.sender),
        content,
        messageId: pending.messageId,
        timestamp: pending.timestamp,
      },
      imageUrls,
    };
  }
}
