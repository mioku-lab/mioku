import type { ChatMessage } from "../../types";

const OPEN_QUESTION_TTL_MS = 60 * 60_000;
const MAX_OPEN_QUESTIONS = 3;
const MAX_QUESTION_CHARS = 180;
const QUESTION_HINT =
  /^(?:请问|问一下|问下|谁知道|有人知道|有没有人|谁能|谁可以|求问|求教|求助|咋办|怎么办|为什么|为啥|怎么|如何|能不能|可不可以|是不是|有没有|什么|哪里|哪儿)/;
const REQUEST_HINT =
  /(?:帮我|帮忙|求解|求推荐|求个|蹲一个|有人会|谁会|懂哥|大佬(?:帮|救|看))/;
const QUESTION_ENDING =
  /(?:什么|哪里|哪儿|谁|怎么|如何|为什么|为啥|哪个|哪些|什么时候|多少|有没有|能不能|可不可以|是不是|吗|呢)[。.!！~～]*$/u;
const RESOLVED_HINT = /(?:解决了|搞定了|知道了|没事了|不用了|已经好了)/;

export interface GroupOpenQuestion {
  messageId?: string;
  userId: string;
  userName: string;
  content: string;
  timestamp: number;
  laterMessages: number;
  laterPeople: number;
}

export interface GroupSituation {
  now: number;
  lastBotAt?: number;
  lastBotContent?: string;
  lastHumanAt?: number;
  /** 机器人上次发言之后，群里新增的真人消息数 */
  userMessagesSinceBot: number;
  openQuestions: GroupOpenQuestion[];
}

export interface GroupSituationInput {
  history: ChatMessage[];
  selfId?: string;
  botNicknames?: string[];
  /** 当前触发消息自身不算“悬着的问题” */
  excludeMessageIds?: Set<string>;
  /** 候选问题保留多久；主动消息会传更大的窗口 */
  questionTtlMs?: number;
  now?: number;
}

function cleanContent(content: string): string {
  return String(content || "")
    .replace(/\s+/g, " ")
    .trim();
}

function looksLikeQuestion(content: string): boolean {
  if (!content) return false;
  if (/[?？]/.test(content)) return true;
  if (QUESTION_HINT.test(content)) return true;
  if (QUESTION_ENDING.test(content)) return true;
  if (REQUEST_HINT.test(content)) return true;
  return false;
}

function isAddressedToOther(
  content: string,
  selfId: string,
  nicknames: string[],
): boolean {
  if (/^\s*↪\s*reply to\s+#/.test(content)) return true;

  const mentions = content.matchAll(/@[^@\s()]+\(([^)\s]+)\)/g);
  let sawOther = false;
  for (const match of mentions) {
    const id = String(match[1] || "").trim();
    if (id && id !== selfId && id !== "all" && id !== "everyone") {
      sawOther = true;
    }
  }
  if (sawOther) return true;

  const lower = content.toLowerCase();
  for (const nickname of nicknames) {
    const needle = nickname.trim().toLowerCase();
    if (needle && lower.includes(needle)) return true;
  }
  return false;
}

function mentionsAuthor(
  content: string,
  authorName: string,
  authorId: string,
): boolean {
  if (!authorId && !authorName) return false;
  const compact = content.replace(/\s+/g, "");
  if (authorId) {
    if (
      compact.includes(`@${authorName.replace(/\s+/g, "")}(${authorId})`) ||
      compact.includes(`@${authorId}`)
    ) {
      return true;
    }
  }
  return false;
}

function replyReferences(content: string, messageId?: string): boolean {
  if (!messageId) return false;
  return (
    content.includes(`↪ reply to #${messageId}`) ||
    new RegExp(`#${escapeRegExp(messageId)}(?!\\d)`).test(content)
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 从当前历史里整理群聊现场。这里只输出可验证的事实与候选，
 * “到底是不是在等人回答”留给主模型结合记录判断。
 */
export function buildGroupSituation(
  input: GroupSituationInput,
): GroupSituation {
  const now = input.now ?? Date.now();
  const history = [...input.history].sort((a, b) => a.timestamp - b.timestamp);
  const selfId = String(input.selfId ?? "").trim();
  const nicknames = (input.botNicknames ?? [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  const excludeIds = input.excludeMessageIds ?? new Set<string>();
  const questionTtlMs = input.questionTtlMs ?? OPEN_QUESTION_TTL_MS;

  const lastBotIndex = findLastIndex(
    history,
    (msg) => msg.role === "assistant",
  );
  const lastBot = lastBotIndex >= 0 ? history[lastBotIndex] : undefined;
  const lastHuman = [...history].reverse().find((msg) => msg.role === "user");
  const sinceBotFloor = lastBot?.timestamp ?? now - questionTtlMs;
  const userMessagesSinceBot = history.filter(
    (msg) => msg.role === "user" && msg.timestamp > sinceBotFloor,
  ).length;

  const openQuestions: GroupOpenQuestion[] = [];
  for (let index = 0; index < history.length; index += 1) {
    const msg = history[index];
    if (msg.role !== "user") continue;
    if (msg.timestamp < now - questionTtlMs) continue;
    const messageId = String(msg.messageId ?? "").trim();
    if (messageId && excludeIds.has(messageId)) continue;

    const content = cleanContent(msg.content);
    if (!content || !looksLikeQuestion(content)) continue;
    if (isAddressedToOther(content, selfId, nicknames)) continue;

    let resolved = false;
    let laterMessages = 0;
    const laterPeople = new Set<string>();
    for (let later = index + 1; later < history.length; later += 1) {
      const next = history[later];
      if (next.timestamp <= msg.timestamp) continue;
      if (next.role === "assistant") {
        resolved = true;
        break;
      }
      const nextContent = cleanContent(next.content);
      if (!nextContent) continue;
      if (replyReferences(nextContent, messageId)) {
        resolved = true;
        break;
      }
      if (mentionsAuthor(nextContent, msg.userName || "", msg.userId || "")) {
        resolved = true;
        break;
      }
      if (String(next.userId ?? "") === String(msg.userId ?? "")) {
        if (RESOLVED_HINT.test(nextContent)) {
          resolved = true;
          break;
        }
        continue;
      }
      if (next.userId) laterPeople.add(String(next.userId));
      laterMessages += 1;
    }
    if (resolved) continue;

    openQuestions.push({
      messageId: messageId || undefined,
      userId: String(msg.userId ?? ""),
      userName: msg.userName || "某人",
      content,
      timestamp: msg.timestamp,
      laterMessages,
      laterPeople: laterPeople.size,
    });
  }

  return {
    now,
    lastBotAt: lastBot?.timestamp,
    lastBotContent: lastBot ? cleanContent(lastBot.content) : undefined,
    lastHumanAt: lastHuman?.timestamp,
    userMessagesSinceBot,
    openQuestions: openQuestions.slice(-MAX_OPEN_QUESTIONS),
  };
}

/** 渲染给主模型看的现场块；没有需要强调的内容时也保留时间锚点。 */
export function renderGroupSituation(situation: GroupSituation): string {
  const lines = ["## 群聊现场（程序整理的事实，不是新消息）"];
  if (situation.lastBotAt) {
    lines.push(
      `- 你上次在群里说话：${formatClock(situation.lastBotAt)}（${formatAgo(situation.now - situation.lastBotAt)}前），之后群里新增了 ${situation.userMessagesSinceBot} 条真人消息。`,
    );
  } else {
    lines.push("- 你在当前记录里还没有发过言。");
  }
  if (situation.lastHumanAt) {
    lines.push(
      `- 群里最近一次有人说话：${formatClock(situation.lastHumanAt)}（${formatAgo(situation.now - situation.lastHumanAt)}前）。`,
    );
  }

  if (situation.openQuestions.length > 0) {
    lines.push(
      "- 可能还悬着的话头（只表示之后没看到明确回复，不等于肯定没人回答；是否要接由你判断）：",
    );
    for (const question of situation.openQuestions) {
      const detail =
        question.laterMessages === 0
          ? "之后还没人接话"
          : `之后有 ${question.laterMessages} 条消息（${question.laterPeople} 人），但没看到明确回复`;
      lines.push(
        `  - ${formatClock(question.timestamp)} ${question.userName}（${question.userId || "未知"}）：${clip(question.content)} —— ${detail}`,
      );
    }
    lines.push(
      "  这些只是线索，不要机械复述或逐个回应；只挑与此刻要做的事真正相关的内容。",
    );
  }

  return lines.join("\n");
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) return index;
  }
  return -1;
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatAgo(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

function clip(text: string): string {
  return text.length > MAX_QUESTION_CHARS
    ? `${text.slice(0, MAX_QUESTION_CHARS)}…`
    : text;
}
