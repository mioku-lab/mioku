import type { AIInstance, Logger } from "mioku";
import type { ChatConfig, ChatMessage } from "../types";
import { extractJsonObject } from "../utils/json";
import { WORKING_MAX_TOKENS } from "../utils/model";
import { readField } from "../utils/record";

/** 判断只需要最近的几轮上下文，比正式回复的历史短得多 */
export const REPLY_GATE_HISTORY_COUNT = 20;

const CONTENT_MAX_CHARS = 200;
const REASON_MAX_CHARS = 40;

type GateLogger = Pick<Logger, "debug" | "warn">;

export interface ReplyGateRequest {
  cfg: ChatConfig;
  botNickname: string;
  /** 命中的昵称；只被引用时为空 */
  nickname?: string;
  quotedBot: boolean;
  /** 引用的消息平台和本地都查不到，需要模型判断是不是在跟机器人说话 */
  quotedUnknown?: boolean;
  senderName: string;
  text: string;
  messageId?: string;
  history: ChatMessage[];
}

export interface ReplyGateDecision {
  reply: boolean;
  reason: string;
}

export interface AmbientGateRequest {
  cfg: ChatConfig;
  botNickname: string;
  senderName: string;
  text: string;
  messageId?: string;
  history: ChatMessage[];
}

/** 弱信号（引用／昵称命中）该接话还是沉默；判断不了时按需要回复处理 */
export async function decideReplyGate(
  ai: AIInstance | undefined,
  log: GateLogger,
  req: ReplyGateRequest,
): Promise<ReplyGateDecision> {
  const fallbackReply = !req.quotedUnknown;
  if (!ai) {
    log.warn("[ReplyGate] 工作模型不可用，按需要回复处理");
    return { reply: fallbackReply, reason: "no-ai" };
  }

  let content: string;
  try {
    content = await ai.generateText({
      prompt: buildPrompt(req),
      messages: [],
      model: req.cfg.workingModel || req.cfg.model,
      max_tokens: WORKING_MAX_TOKENS,
    });
  } catch (err) {
    log.warn(`[ReplyGate] 判断失败，按需要回复处理: ${err}`);
    return { reply: fallbackReply, reason: "request-failed" };
  }

  let parsed: unknown;
  try {
    parsed = extractJsonObject(content || "");
  } catch {
    parsed = undefined;
  }

  const reply = readField(parsed, "reply");
  if (typeof reply !== "boolean") {
    log.warn(
      `[ReplyGate] 返回内容无法解析，按需要回复处理: ${String(content || "").slice(0, 80)}`,
    );
    return { reply: fallbackReply, reason: "parse-failed" };
  }

  const reason = String(readField(parsed, "reason") ?? "")
    .trim()
    .slice(0, REASON_MAX_CHARS);
  log.debug(`[ReplyGate] reply=${reply} reason=${reason}`);
  return { reply, reason };
}

function buildPrompt(req: ReplyGateRequest): string {
  const aliases = (req.cfg.nicknames || [])
    .map((name) => String(name || "").trim())
    .filter((name) => name && name !== req.botNickname);
  const aliasLine =
    aliases.length > 0 ? `，也可能被叫成 ${aliases.join("、")}` : "";
  const triggerLine = req.quotedBot
    ? `这条消息引用了你说过的话${req.nickname ? `，文字里还出现了「${req.nickname}」` : ""}`
    : req.quotedUnknown
      ? `这条消息引用了某条当前查不到原消息的内容${req.nickname ? `，文字里还出现了「${req.nickname}」` : ""}`
      : `这条消息的文字里出现了你的名字「${req.nickname}」`;

  return `你是群聊里的机器人，名字是 ${req.botNickname}${aliasLine}。${triggerLine}，但这不一定是在跟你说话。

最近的群聊记录（从旧到新）：
${formatHistory(req.history, req.messageId)}

要判断的消息：
[${req.senderName}]：${req.text.trim() || "(没有文字内容)"}

判断标准：
- 该回：明确在叫你、问你问题、请你帮忙、跟你打招呼，或者接着你说的话往下说。
- 可以不回：只是聊天时顺带带出了你的名字（比如在聊别的人或东西），或者这句话是冲着别人说的。
- 如果引用的原消息查不到，不要因为它“可能是你”就默认该回；结合上下文拿不准就不回。
- 拿不准的时候，接一句或者不出声都行，怎么自然怎么来。

只输出一个 JSON 对象，不要输出任何别的内容：
{"reply": true, "reason": "一句话理由"}
{"reply": false, "reason": "一句话理由"}`;
}


/** 非唤醒消息的插话判断；拿不准就不回，失败也按不回处理。 */
export async function decideAmbientGate(
  ai: AIInstance | undefined,
  log: GateLogger,
  req: AmbientGateRequest,
): Promise<ReplyGateDecision> {
  if (!ai) return { reply: false, reason: "no-ai" };
  let content: string;
  try {
    content = await ai.generateText({
      prompt: buildAmbientPrompt(req),
      messages: [],
      model: req.cfg.workingModel || req.cfg.model,
      max_tokens: WORKING_MAX_TOKENS,
    });
  } catch (err) {
    log.warn(`[AmbientGate] 判断失败，本轮不插话: ${err}`);
    return { reply: false, reason: "request-failed" };
  }

  let parsed: unknown;
  try {
    parsed = extractJsonObject(content || "");
  } catch {
    parsed = undefined;
  }
  const reply = readField(parsed, "reply");
  if (typeof reply !== "boolean") {
    log.debug(
      `[AmbientGate] 无法解析，按不插话处理: ${String(content || "").slice(0, 80)}`,
    );
    return { reply: false, reason: "parse-failed" };
  }
  const reason = String(readField(parsed, "reason") ?? "")
    .trim()
    .slice(0, REASON_MAX_CHARS);
  log.debug(`[AmbientGate] reply=${reply} reason=${reason}`);
  return { reply, reason };
}

function buildAmbientPrompt(req: AmbientGateRequest): string {
  return `你是群聊里的机器人，名字是 ${req.botNickname}。这条群消息没有 @ 你，也没有引用你说的话。

最近的群聊记录（从旧到新）：
${formatHistory(req.history, req.messageId)}

当前消息：
[${req.senderName}]：${req.text.trim() || "(没有文字内容)"}

判断现在自然插一句话是否合适：
- 该接：群里的问题正好你能给出具体、有用的回答；话题直接涉及你或你的能力；你接一句能让话题更清楚。
- 不该接：这是别人之间的对话或玩笑；已经有人回答过了；你只能泛泛附和、重复别人或没话找话；拿不准。
- 大多数普通群聊消息不需要你参与。不要为了显得活跃而回复。

只输出一个 JSON 对象，不要输出任何别的内容：
{"reply": true, "reason": "一句话理由"}
{"reply": false, "reason": "一句话理由"}`;
}

function formatHistory(
  history: ChatMessage[],
  excludeMessageId?: string,
): string {
  const usable = excludeMessageId
    ? history.filter(
        (msg) => String(msg.messageId ?? "") !== excludeMessageId,
      )
    : history;

  const lines: string[] = [];
  for (const msg of usable.slice(-REPLY_GATE_HISTORY_COUNT)) {
    const content = String(msg.content ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!content) continue;
    lines.push(
      `[${formatClock(msg.timestamp)}] ${msg.userName || "unknown"}: ${content.slice(0, CONTENT_MAX_CHARS)}`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : "(没有可用的聊天记录)";
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${hour}:${minute}`;
}
