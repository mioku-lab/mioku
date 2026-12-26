import type { AIInstance, AITool, Logger, ToolCallRecord } from "mioku";
import type {
  ChatMessage,
  ChatResult,
  TargetMessage,
  ToolContext,
} from "../types";
import type { HumanizeEngine } from "../humanize";
import { isPseudoHumanEnabled } from "../humanize";
import type { SkillSessionManager } from "../manage/skill-session";
import { buildStructuredUserMessages } from "../manage/group-structured-history";
import { mainModelSupportsVision } from "../utils/model";
import { contentText, type ChatCompletionMessageParam } from "./model-content";
import { isRecord } from "../utils/record";
import { createTools } from "./tools";
import {
  buildDynamicUserContext,
  buildStaticSystemPrompt,
  type TurnPrompt,
} from "./prompt";
import {
  isExternalSkillAllowed,
  isSkillAllowedForRole,
} from "./external-skills";
import {
  mergeQuoteMarkerUnits,
  splitOutgoingUnits,
} from "./media/markdown-message";
import { prepareImageUrlsForModel } from "./media/image-compress";
import {
  cleanMarkers,
  extractNoReply,
  stripPokeNarration,
} from "./engine/reply-text";
import { normalizeLiteralNewlines } from "./text/newlines";
import { createReplyStream } from "./engine/reply-stream";
import {
  buildRequestMessages,
  persistStructuredHistory,
  type StructuredHistoryRunContext,
} from "./engine/request-messages";
import { buildSessionTools, createWebToolBudget } from "./engine/session-tools";
import {
  estimateChatHistoryTokens,
  estimateMessagesTokens,
  estimateTextTokens,
} from "./engine/token-estimate";
import {
  buildUsageContext,
  generateToolFailureReply,
  isToolErrorResult,
} from "./engine/tool-failure";

export type { StructuredHistoryRunContext };

/** 工具循环轮次上限：固定值，不随配置变化 */
const MAX_TOOL_ITERATIONS = 30;

/** 引擎依赖的插件级单例 */
export interface ChatEngineDeps {
  aiInstance: AIInstance;
  humanize: HumanizeEngine;
  skillManager: SkillSessionManager;
}

/** 一轮对话的输入 */
export interface ChatEngineTurn {
  toolCtx: ToolContext;
  history: ChatMessage[];
  targetMessage: TargetMessage;
  prompt: TurnPrompt;
  structuredHistory?: StructuredHistoryRunContext;
  extraTools?: AITool[];
}

/** 在当前请求内跑一轮工具循环 */
export async function runChat(
  deps: ChatEngineDeps,
  turn: ChatEngineTurn,
): Promise<ChatResult> {
  const { aiInstance: ai, humanize, skillManager } = deps;
  const { toolCtx, history, targetMessage, prompt, extraTools } = turn;
  const { config, sessionId, aiService } = toolCtx;
  const log = toolCtx.ctx.logger;
  const pseudoHuman = isPseudoHumanEnabled(config);
  const imperfection =
    prompt.replyType === "notice"
      ? undefined
      : humanize.imperfection.createPlan(config);

  const { tools: chatTools } = createTools(toolCtx, skillManager);
  const activeSkillsInfo = skillManager.getActiveSkillsInfo(
    sessionId,
    (skillName) =>
      config.enableExternalSkills &&
      isExternalSkillAllowed(config, skillName) &&
      isSkillAllowedForRole(
        aiService.getSkill(skillName),
        toolCtx.triggerSkillRole,
      ),
  );

  const staticPrompt = buildStaticSystemPrompt({
    config,
    aiService,
    triggerSkillRole: toolCtx.triggerSkillRole,
  });
  const structured =
    toolCtx.groupId && turn.structuredHistory?.currentUserInputs.length
      ? turn.structuredHistory
      : undefined;
  const currentMessageIds = new Set<string>();
  if (structured) {
    for (const input of structured.currentUserInputs) {
      const id = String(input.messageId ?? "").trim();
      if (id) currentMessageIds.add(id);
    }
  }
  const cachedHistory = structured
    ? structured.manager
        .getMessages(sessionId, structured.ttlMs)
        .filter((message) => {
          const id = structuredUserMessageId(message);
          return !id || !currentMessageIds.has(id);
        })
    : [];
  const currentUserMessages = structured
    ? buildStructuredUserMessages(structured.currentUserInputs)
    : [];

  const excludeHistoryMessageIds = new Set(currentMessageIds);
  let excludeOwnHistoryAfter: number | undefined;
  const includeStructuredTime = (timestamp: number) => {
    if (!Number.isFinite(timestamp)) return;
    excludeOwnHistoryAfter =
      excludeOwnHistoryAfter === undefined
        ? timestamp
        : Math.min(excludeOwnHistoryAfter, timestamp);
  };
  for (const message of cachedHistory) {
    if (message.role !== "user") continue;
    const id = structuredUserMessageId(message);
    if (id) excludeHistoryMessageIds.add(id);
    const timestamp = structuredUserMessageTime(message);
    if (timestamp !== undefined) includeStructuredTime(timestamp);
  }
  if (structured) {
    for (const input of structured.currentUserInputs) {
      includeStructuredTime(input.timestamp);
    }
  }
  const targetContentIncluded = Boolean(structured);

  const dynamicUserContext = buildDynamicUserContext({
    ...prompt,
    config,
    chatHistory: history,
    targetMessage,
    targetContentIncluded,
    excludeHistoryMessageIds,
    excludeOwnHistoryAfter,
    currentEmotion: pseudoHuman
      ? undefined
      : humanize.emotionAgent.getCurrent(sessionId).current,
    activeSkillsInfo: activeSkillsInfo || undefined,
  });

  log.info(
    `[chat-engine] Session ${sessionId} | target: ${targetMessage.userName}(${targetMessage.userId}): "${targetMessage.content}"`,
  );
  if (config.debug) {
    log.info(
      `[chat-engine] context: cachedHistory=${cachedHistory.length} currentUserMessages=${currentUserMessages.length} excludeOwnAfter=${excludeOwnHistoryAfter ?? "none"}`,
    );
    log.info("[chat-engine] === Static System Prompt ===");
    log.info(staticPrompt);
    log.info("[chat-engine] === Dynamic User Context ===");
    log.info(dynamicUserContext);
    log.info("[chat-engine] === End Prompts ===");
  }
  const directImageUrls = mainModelSupportsVision(aiService, config.model)
    ? toolCtx.pendingImageUrls
    : undefined;

  const usageId = `chat:${sessionId}:${Date.now()}:${Math.random()
    .toString(36)
    .slice(2, 10)}`;
  const systemPromptTokens = estimateTextTokens(staticPrompt);
  const chatHistoryTokens = estimateChatHistoryTokens(history);
  const currentUserTokens = estimateMessagesTokens(
    buildRequestMessages({
      staticPrompt,
      dynamicUserContext,
      targetMessage,
      currentUserMessages,
      targetInDynamic: !targetContentIncluded,
      imageUrls: directImageUrls,
    }).filter((message) => message.role !== "system"),
  );
  // 体积过大的图片先压缩再发给主模型；估算按固定 token 计，用原始 URL 即可
  const modelImageUrls = directImageUrls
    ? await prepareImageUrlsForModel(directImageUrls)
    : undefined;
  const usageContext = buildUsageContext(toolCtx, targetMessage, {
    usageId,
    source: "chat",
  });

  if (structured) structured.manager.touch(sessionId, structured.ttlMs);

  const onTextContent = toolCtx.onTextContent;
  const stream =
    config.stream && onTextContent
      ? createReplyStream(async (text, _unitIndex, sentIndex) => {
          const applied = imperfection?.apply(text) ?? { text };
          const outgoing = applied.correction
            ? `${applied.text}\n${applied.correction}`
            : applied.text;
          const messageId = await onTextContent(outgoing, sentIndex);
          (toolCtx.sentMessageIndices ??= new Set<number>()).add(sentIndex);
          if (messageId) {
            (toolCtx.sentMessageIds ??= new Map<number, string>()).set(
              sentIndex,
              messageId,
            );
          }
          return outgoing;
        })
      : undefined;
  const webBudget = createWebToolBudget(config.searxng.maxSearchCount);

  const runComplete = () =>
    ai.complete({
      model: config.model,
      messages: buildRequestMessages({
        staticPrompt,
        dynamicUserContext,
        targetMessage,
        cachedHistory,
        currentUserMessages,
        targetInDynamic: !targetContentIncluded,
        imageUrls: modelImageUrls,
      }),
      usageContext,
      usageContextTokens: chatHistoryTokens,
      usageBreakdown: {
        systemPromptTokens,
        chatHistoryTokens,
        otherContextTokens: currentUserTokens,
      },
      executableToolsProvider: () =>
        buildSessionTools(
          toolCtx,
          {
            chatTools,
            skillTools: skillManager.getTools(sessionId),
            extraTools,
          },
          webBudget,
        ),
      maxIterations: MAX_TOOL_ITERATIONS,
      stream: Boolean(stream),
      onTextDelta: stream ? (delta) => stream.push(delta) : undefined,
    });
  const response = ai.withUsageContext
    ? await ai.withUsageContext(usageContext, runComplete)
    : await runComplete();

  const humanizeInput = {
    sessionId,
    botNickname: prompt.botNickname,
    chatHistory: history,
    targetMessage,
  };
  if (!pseudoHuman) {
    humanize.emotionAgent
      .refreshIfNeeded(humanizeInput)
      .catch((err) =>
        log.warn(`[chat-engine] background emotion refresh failed: ${err}`),
      );
  }

  if (stream) await stream.end();

  const allToolCalls = response.allToolCalls || [];
  if (config.debug) {
    logRawResponse(log, response.content, response.reasoning, allToolCalls);
  }

  if (shouldEndSession(allToolCalls)) {
    persistStructuredHistory(
      structured,
      sessionId,
      response.turnMessages,
      currentUserMessages,
      [],
    );
    log.info(`[chat-engine] Session ${sessionId} ended by tool`);
    aiService.finalizeUsage?.(usageId, {
      sentUserMessages: 0,
      sentAssistantMessages: 0,
    });
    return {
      messages: [],
      toolCalls: allToolCalls,
      protocolMessages: response.turnMessages,
    };
  }

  const allowNoReply =
    prompt.replyType === "ambient" || prompt.replyType === "proactive";
  const noReply = extractNoReply(response.content || "");
  if (allowNoReply && noReply.suppressed && allToolCalls.length === 0) {
    aiService.finalizeUsage?.(usageId, {
      sentUserMessages: 1,
      sentAssistantMessages: 0,
    });
    log.info(`[chat-engine] Session ${sessionId} done | model chose NO_REPLY`);
    return {
      messages: [],
      toolCalls: allToolCalls,
      protocolMessages: response.turnMessages,
      suppressed: true,
    };
  }

  const failedToolCalls = allToolCalls.filter((toolCall) =>
    isToolErrorResult(toolCall.result),
  );
  let cleanedText = normalizeLiteralNewlines(
    cleanMarkers(allowNoReply ? noReply.text : (response.content || "")),
  );
  if (failedToolCalls.length > 0 && !cleanedText.trim()) {
    cleanedText = await generateToolFailureReply(
      ai,
      toolCtx,
      staticPrompt,
      targetMessage,
      failedToolCalls,
    );
  }

  if (cleanedText.trim()) {
    if (!pseudoHuman) {
      const emotionIntent =
        humanize.emotionAgent.parseEmotionIntent(cleanedText);
      if (emotionIntent) {
        humanize.emotionAgent.setEmotion(sessionId, emotionIntent);
      }
    }
    cleanedText = humanize.emotionAgent.cleanEmotionMarkers(cleanedText).trim();
  }
  if (prompt.replyType === "poked") {
    cleanedText = stripPokeNarration(cleanedText);
  }

  const finalMessages = mergeQuoteMarkerUnits(
    splitOutgoingUnits(cleanedText),
  ).filter((unit) => unit.trim() && unit.trim() !== "---");
  let outgoingMessages: string[];
  if (stream && stream.sent.length > 0) {
    outgoingMessages = [...stream.sent];
  } else {
    outgoingMessages = [];
    for (const message of finalMessages) {
      const applied = imperfection?.apply(message) ?? { text: message };
      outgoingMessages.push(applied.text);
      if (applied.correction) outgoingMessages.push(applied.correction);
    }
  }
  aiService.finalizeUsage?.(usageId, {
    sentUserMessages: 1,
    sentAssistantMessages: outgoingMessages.length,
  });

  log.info(
    `[chat-engine] Session ${sessionId} done | ${outgoingMessages.length} msg(s), ${allToolCalls.length} tool call(s)`,
  );

  persistStructuredHistory(
    structured,
    sessionId,
    response.turnMessages,
    currentUserMessages,
    outgoingMessages,
  );

  return {
    messages: outgoingMessages,
    toolCalls: allToolCalls,
    protocolMessages: response.turnMessages,
  };
}

function structuredUserMessageId(
  message: ChatCompletionMessageParam,
): string {
  const match = structuredUserText(message).match(
    /^Message ID:\s*([^\s]+)$/m,
  );
  return match?.[1]?.trim() ?? "";
}

function structuredUserMessageTime(
  message: ChatCompletionMessageParam,
): number | undefined {
  const match = structuredUserText(message).match(
    /^Time:\s*(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/m,
  );
  if (!match) return undefined;
  const timestamp = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  ).getTime();
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function structuredUserText(message: ChatCompletionMessageParam): string {
  if (message.role !== "user") return "";
  return typeof message.content === "string"
    ? message.content
    : contentText(message.content);
}

function shouldEndSession(toolCalls: ToolCallRecord[]): boolean {
  return toolCalls.some(
    (toolCall) =>
      toolCall.name === "end_session" &&
      isRecord(toolCall.result) &&
      Boolean(toolCall.result.ended),
  );
}

function logRawResponse(
  log: Logger,
  content: string | null,
  reasoning: string | null,
  toolCalls: ToolCallRecord[],
): void {
  log.info("[chat-engine] === Raw AI Reply ===");
  log.info(content || "(empty)");
  log.info("[chat-engine] === End Raw AI Reply ===");
  if (reasoning) log.info(`[chat-engine] AI reasoning: ${reasoning}`);
  for (const toolCall of toolCalls) {
    const resultPreview = JSON.stringify(toolCall.result);
    log.info(
      `[chat-engine] Tool call: ${toolCall.name}(${JSON.stringify(toolCall.arguments).substring(0, 100)})`,
    );
    log.info(
      `[chat-engine] Tool result: ${toolCall.name} -> ${resultPreview ? resultPreview.substring(0, 300) : "undefined"}`,
    );
  }
}
