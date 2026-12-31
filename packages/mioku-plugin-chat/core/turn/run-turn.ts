import type { AITool, ChatRuntimePromptInjection, MiokuContext } from "mioku";
import type { ChatPluginContext } from "../../context";
import type {
  ChatConfig,
  ChatMessage,
  ChatResult,
  ChatTarget,
  ChatTurnEvent,
  GroupEventContexts,
  ReplyContextType,
  ReviewMessages,
  TargetMessage,
} from "../../types";
import type { HumanizeEngine } from "../../humanize";
import type { SessionTurnSource } from "../../manage/session-turn-scheduler";
import {
  structuredInputOf,
  type StructuredUserInput,
} from "../../manage/group-structured-history";
import { eventAdapter } from "../../utils/adapter";
import { getBotRole, getGroupInfoData } from "../../utils/group";
import { runChat } from "../chat-engine";
import type { TurnPrompt } from "../prompt";
import { loadChatHistory } from "../history/group-history";
import { buildGroupSituation, renderGroupSituation } from "../group/situation";
import { renderSelfState } from "../self/render";
import { buildToolContext } from "./tool-context";
import { finalizeChatTurn } from "./finalize";

interface TurnPolicy {
  replyType: ReplyContextType;
  /** AI 请求限流标签；为空则不经过限流守卫 */
  rateLimitLabel?: (target: ChatTarget) => string;
  /** full：话题 + 发言风格样本；topic：只要话题 */
  humanize: "full" | "topic";
  structuredHistory: boolean;
  /** 群聊里同时确保触发者的个人会话 */
  personalSession: boolean;
  /** 由真实消息事件触发 */
  live: boolean;
  /** 是否允许边生成边发送，主动/接话轮先完整生成再判断是否发送 */
  stream: boolean;
}

/** 各触发来源的差异集中在这里；群事件上下文对所有群聊轮次生效 */
const TURN_POLICIES: Record<SessionTurnSource, TurnPolicy> = {
  message: {
    replyType: "reply",
    rateLimitLabel: (t) => (t.groupId ? "group-chat" : "private-chat"),
    humanize: "full",
    structuredHistory: true,
    personalSession: true,
    live: true,
    stream: true,
  },
  poke: {
    replyType: "poked",
    rateLimitLabel: () => "poke",
    humanize: "full",
    structuredHistory: false,
    personalSession: false,
    live: true,
    stream: false,
  },
  cooldown: {
    replyType: "review",
    rateLimitLabel: () => "cooldown",
    humanize: "full",
    structuredHistory: true,
    personalSession: false,
    live: true,
    stream: true,
  },
  "dynamic-delay": {
    replyType: "review",
    rateLimitLabel: () => "dynamic-delay",
    humanize: "full",
    structuredHistory: true,
    personalSession: false,
    live: true,
    stream: true,
  },
  "queued-message": {
    replyType: "comment",
    rateLimitLabel: () => "queue",
    humanize: "full",
    structuredHistory: true,
    personalSession: false,
    live: true,
    stream: true,
  },
  ambient: {
    replyType: "ambient",
    rateLimitLabel: (t) => (t.groupId ? "ambient-group" : "ambient"),
    humanize: "full",
    structuredHistory: true,
    personalSession: false,
    live: false,
    stream: false,
  },
  proactive: {
    replyType: "proactive",
    rateLimitLabel: (t) => (t.groupId ? "proactive-group" : "proactive"),
    humanize: "full",
    structuredHistory: false,
    personalSession: false,
    live: false,
    stream: false,
  },
  "chat-runtime": {
    replyType: "reply",
    humanize: "topic",
    structuredHistory: false,
    personalSession: true,
    live: false,
    stream: true,
  },
};

export interface ChatTurnRequest {
  source: SessionTurnSource;
  target: ChatTarget;
  cfg: ChatConfig;
  /** 回复用的事件（取 bot、引用回复）；合并多条时取第一条 */
  event?: ChatTurnEvent;
  /** 本轮涉及的所有发送者，技能权限按其中最低的身份；缺省只看 event */
  authEvents?: readonly ChatTurnEvent[];
  /** 可以传 Promise：调用方并行准备的内容会在拉完历史之后再等 */
  targetMessage: TargetMessage | Promise<TargetMessage>;
  /** 写进结构化历史的本轮输入，缺省取 targetMessage */
  structuredInputs?: StructuredUserInput[];
  reviewMessages?: ReviewMessages;
  pendingImageUrls?: string[];
  promptInjections?: ChatRuntimePromptInjection[];
  extraTools?: AITool[];
  /** 覆盖本轮回复场景；chat-runtime 的 notice 用它区分系统通知 */
  replyType?: ReplyContextType;
  /** false：只生成不发送 */
  send?: boolean;
  /** 覆盖本轮是否流式发送 */
  stream?: boolean;
  /** 发送前最后检查；返回 false 则放弃发送和入库 */
  beforeSend?: () => boolean;
  /** 覆盖记忆检索用的查询文本 */
  memoryQuery?: string;
}

/** 跑一轮对话：准备上下文 → 调模型 → 发送入库；被限流时返回 null */
export async function runChatTurn(
  pluginCtx: ChatPluginContext,
  req: ChatTurnRequest,
): Promise<ChatResult | null> {
  const policy = TURN_POLICIES[req.source];
  const replyType = req.replyType ?? policy.replyType;
  const isNotice = replyType === "notice";
  const { ctx, db, sessionManager } = pluginCtx;
  const { target, cfg, event } = req;
  const { groupId, selfId, sessionId, userId } = target;
  const send = req.send !== false;
  const stream = send && (req.stream ?? policy.stream);

  const stickerTurnToken = policy.live
    ? pluginCtx.stickerAutoSend.beginTurn(target.sessionId)
    : undefined;
  sessionManager.getOrCreate(
    sessionId,
    groupId ? "group" : "personal",
    groupId ?? userId,
  );
  if (policy.personalSession && groupId && userId) {
    sessionManager.getOrCreate(`personal:${userId}`, "personal", userId);
  }

  const [history, botRole, groupInfo, selfState] = await Promise.all([
    isNotice
      ? Promise.resolve([] as ChatMessage[])
      : loadChatHistory(ctx, db, target, cfg.historyCount),
    groupId ? getBotRole(ctx, groupId, selfId) : ("member" as const),
    groupId && !isNotice
      ? getGroupInfoData(ctx, groupId, selfId, event?.group_name)
      : { groupName: event?.group_name, memberCount: undefined },
    isNotice ? Promise.resolve(undefined) : pluginCtx.selfState.build(),
  ]);
  const targetMessage = await req.targetMessage;
  const botNickname = resolveBotNickname(ctx, cfg, selfId, event);
  const situation = groupId && !isNotice
    ? buildGroupSituation({
        history,
        selfId,
        botNicknames: [botNickname, ...(cfg.nicknames || [])],
        excludeMessageIds: targetMessage.messageId
          ? new Set([String(targetMessage.messageId)])
          : undefined,
      })
    : undefined;
  const openQuestionQuery =
    replyType === "poked"
      ? situation?.openQuestions
          .map(
            (question) =>
              `${question.userName}: ${question.content}`,
          )
          .join("\n")
      : "";
  const memoryContext = isNotice
    ? ""
    : await buildMemoryContext(pluginCtx, {
        groupId,
        sessionId,
        userId,
        userName: targetMessage.userName,
        adapter: eventAdapter(ctx, event, selfId),
        query:
          req.memoryQuery ??
          (openQuestionQuery || memoryQueryOf(targetMessage, history)),
      });

  const structuredHistory =
    policy.structuredHistory && groupId
      ? {
          manager: pluginCtx.groupStructuredHistory,
          ttlMs: cfg.groupStructuredHistoryTtlMs,
          currentUserInputs: req.structuredInputs ?? [
            structuredInputOf(targetMessage),
          ],
        }
      : undefined;

  const prompt: TurnPrompt = {
    botNickname,
    botRole,
    isGroup: Boolean(groupId),
    groupName: groupInfo.groupName,
    memberCount: groupInfo.memberCount,
    ...getHumanizeContexts(
      ctx,
      pluginCtx.humanize,
      policy.humanize,
      { sessionId, userId, userName: targetMessage.userName },
      history,
    ),
    ...(isNotice ? {} : buildEventContexts(pluginCtx, target, history)),
    ...(situation
      ? { situationContext: renderGroupSituation(situation), situation }
      : {}),
    ...(selfState ? { selfContext: renderSelfState(selfState) } : {}),
    ...(memoryContext ? { memoryContext } : {}),
    sessionId,
    replyType,
    reviewMessages: req.reviewMessages,
    promptInjections: req.promptInjections,
  };

  const toolCtx = buildToolContext(pluginCtx, {
    target,
    cfg,
    event,
    authEvents: req.authEvents ?? (event ? [event] : []),
    pendingImageUrls: req.pendingImageUrls,
    stream,
    knownUserIds: collectKnownUserIds(history, targetMessage, target),
  });
  const run = () =>
    runChat(pluginCtx, {
      toolCtx,
      history,
      targetMessage,
      prompt,
      structuredHistory,
      extraTools: req.extraTools,
    });
  const label = policy.rateLimitLabel?.(target);
  const result = label
    ? await pluginCtx.runWithRateLimitGuard(run, {
        userId,
        groupId,
        label,
        skipRetryOnRateLimit: true,
      })
    : await run();
  if (!result) return null;
  if (req.beforeSend && !req.beforeSend()) {
    ctx.logger.debug(
      `[chat-turn] send cancelled before finalize | session=${sessionId} source=${req.source}`,
    );
    return null;
  }

  await finalizeChatTurn(pluginCtx, {
    target,
    cfg,
    event,
    result,
    toolCtx,
    send,
  });
  if (
    send &&
    groupId &&
    !result.suppressed &&
    req.source !== "proactive"
  ) {
    pluginCtx.proactiveManager.onBotSpoke(groupId, selfId);
    pluginCtx.ambientReply.onBotSpoke(groupId);
  }
  if (
    send &&
    policy.live &&
    !result.suppressed &&
    stickerTurnToken !== undefined
  ) {
    void pluginCtx.stickerAutoSend
      .afterReply({
        target,
        cfg,
        event,
        result,
        toolCtx,
        live: policy.live,
        replyType,
        botNickname: prompt.botNickname,
        history,
        targetMessage,
        turnToken: stickerTurnToken,
      })
      .catch((error) => {
        pluginCtx.ctx.logger.warn(`[sticker-auto] 自动表情调度失败：${error}`);
      });
  }
  return result;
}

function collectKnownUserIds(
  history: ChatMessage[],
  targetMessage: TargetMessage,
  target: ChatTarget,
): Set<string> {
  const ids = new Set<string>();
  for (const message of history) {
    if (message.userId) ids.add(String(message.userId));
  }
  if (targetMessage.userId) ids.add(String(targetMessage.userId));
  if (target.userId) ids.add(String(target.userId));
  return ids;
}

function memoryQueryOf(target: TargetMessage, history: ChatMessage[]): string {
  const recent = history
    .slice(-2)
    .map((message) => `${message.userName || ""}: ${message.content}`)
    .join("\n");
  return [recent, `${target.userName}: ${target.content}`]
    .filter((line) => line.trim())
    .join("\n")
    .slice(-400);
}

/** 记忆注入永远不抛错：拿不到就当没有 */
async function buildMemoryContext(
  pluginCtx: ChatPluginContext,
  input: {
    groupId?: string;
    adapter?: string;
    sessionId: string;
    userId: string;
    userName: string;
    query: string;
  },
): Promise<string> {
  if (!pluginCtx.memory) return "";
  try {
    return await pluginCtx.memory.buildContext(input);
  } catch (error) {
    pluginCtx.ctx.logger.warn(`[memory] 组装记忆块失败：${error}`);
    return "";
  }
}

function resolveBotNickname(
  ctx: MiokuContext,
  cfg: ChatConfig,
  selfId: string,
  event: ChatTurnEvent | undefined,
): string {
  return (
    cfg.nicknames[0] ||
    ctx.pickBot(selfId)?.nickname ||
    event?.bot?.nickname ||
    "Bot"
  );
}

interface HumanizeContexts {
  topicContext?: string;
  styleSamples?: string;
}

function getHumanizeContexts(
  ctx: MiokuContext,
  humanize: HumanizeEngine,
  scope: TurnPolicy["humanize"],
  who: { sessionId: string; userId: string; userName: string },
  history: ChatMessage[],
): HumanizeContexts {
  const { sessionId, userId, userName } = who;

  const topicContext = humanize.topicTracker.getTopicContext(
    sessionId,
    history[0]?.timestamp,
  );
  const styleSamples =
    scope === "full"
      ? humanize.expressionSampler.buildStyleSamples(sessionId)
      : "";

  ctx.logger.info(
    `[getHumanizeContexts] session=${sessionId} user=${userName} triggerUserId=${scope === "full" ? userId : undefined} topicContext="${topicContext?.slice(0, 100) ?? ""}" styleSamples=${styleSamples.length} 字`,
  );
  return {
    topicContext: topicContext || undefined,
    styleSamples: styleSamples || undefined,
  };
}

function buildEventContexts(
  pluginCtx: ChatPluginContext,
  target: ChatTarget,
  history: ChatMessage[],
): GroupEventContexts {
  if (!target.groupId) return {};
  const historyIds = new Set<string>();
  for (const msg of history) {
    const id = String(msg.messageId ?? "").trim();
    if (id) historyIds.add(id);
  }
  return pluginCtx.groupEvents.buildContexts({
    groupId: target.groupId,
    selfId: target.selfId,
    historySince: history[0]?.timestamp,
    historyIds,
  });
}
