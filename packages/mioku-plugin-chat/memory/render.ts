import type { MemberProfile, MemoryItem, UserMemoryItem } from "./types";

const KIND_HINT: Record<string, string> = {
  fact: "",
  event: "事件",
  preference: "偏好",
  promise: "约定",
  relation: "关系",
  plan: "计划",
  health: "健康",
  other: "",
};

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatDay(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(1, max - 1))}…`;
}

export function formatMemoryLine(
  item: MemoryItem,
  includeQuote: boolean,
  compact = false,
): string {
  const who = item.userId
    ? item.userName || item.userId
    : item.userName || "群";
  const kind = KIND_HINT[item.kind] ?? "";
  const id = item.id ? `#${item.id} ` : "";
  const prefix = `- ${id}${formatDay(item.updatedAt)} ${who}${kind ? `（${kind}）` : ""}：`;
  const content = shorten(item.content, compact ? 100 : 160);
  const detail = !compact && item.detail ? `；${shorten(item.detail, 90)}` : "";
  const quote =
    !compact && includeQuote && item.quote
      ? `（原话「${shorten(item.quote, 60)}」）`
      : "";
  return `${prefix}${content}${detail}${quote}`;
}

export function formatProfileLine(profile: MemberProfile): string {
  const traits = profile.traits.slice(0, 3).join("、");
  const habits = profile.habits.slice(0, 2).join("、");
  const topics = profile.topics.slice(0, 3).join("、");
  const relations = profile.relations.slice(0, 2).join("、");
  const parts: string[] = [];
  if (profile.name) parts.push(`称呼「${profile.name}」`);
  if (traits) parts.push(traits);
  if (habits) parts.push(habits);
  if (topics) parts.push(`常聊${topics}`);
  if (relations) parts.push(relations);
  if (profile.note) parts.push(shorten(profile.note, 120));
  if (parts.length === 0) return "";
  return `- ${profile.name || profile.userId}（${profile.userId}）：${parts.join("；")}`;
}

export interface RenderOptions {
  maxChars: number;
  includeQuote: boolean;
  /** 自动注入用紧凑模式：一条一行、不带原话、总长有上限 */
  compact?: boolean;
  /** 当前说话人的轮廓，优先级最高 */
  speakerProfile?: MemberProfile;
  /** 其他相关成员的轮廓 */
  profiles?: MemberProfile[];
}

/** 渲染注入块 */
export function renderMemoryBlock(
  items: MemoryItem[],
  options: RenderOptions,
): string {
  const { includeQuote, compact = false } = options;
  const maxChars = compact
    ? Math.min(options.maxChars, 1600)
    : options.maxChars;
  if (maxChars <= 0) return "";

  const lines: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (!line) return true;
    if (used + line.length + 1 > maxChars) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };

  const speakerLine = options.speakerProfile
    ? formatProfileLine(options.speakerProfile)
    : "";
  if (speakerLine) push(`【当前说话的人】\n${speakerLine}`);

  const others = (options.profiles ?? [])
    .filter((profile) => profile.userId !== options.speakerProfile?.userId)
    .map(formatProfileLine)
    .filter(Boolean);
  if (others.length > 0) push(`【其他人】\n${others.slice(0, 2).join("\n")}`);

  // 每条记忆在循环里逐条扣预算，段落头也一起算；不能再走 push，
  // 否则整段长度会被重复计进 used，命中多条时整段被丢掉（只剩画像）。
  const memoryHeader = "【记忆】\n";
  const memoryLines: string[] = [];
  for (const item of items) {
    const line = formatMemoryLine(item, includeQuote, compact);
    if (used + memoryHeader.length + line.length + 1 > maxChars) break;
    memoryLines.push(line);
    used += line.length + 1;
  }
  if (memoryLines.length > 0) {
    lines.push(`${memoryHeader}${memoryLines.join("\n")}`);
    used += memoryHeader.length;
  }

  if (lines.length === 0) return "";
  return [
    "## 背景资料（你已经知道，不要复述）",
    "这些是群里的旧事和人物信息，用来帮你理解语境，不是本轮的话题。",
    "- 不要主动提起，不要像背档案一样念出来。",
    "- 只有对方明确问到、或者不说明会误解时，才用一句话带过。",
    "- 不要用这些资料评价现在的人或事。",
    lines.join("\n"),
  ].join("\n");
}

/** 用户跨群/跨插件的长期记忆注入块 */
export function renderUserMemoryBlock(
  items: UserMemoryItem[],
  maxChars: number,
): string {
  if (maxChars <= 0 || items.length === 0) return "";
  const header =
    "## 关于当前用户的长期记忆（可能来自私聊，可能过时；只在确实相关时用，不要主动复述或泄露私聊细节）";
  const lines: string[] = [];
  let used = header.length;
  for (const item of items) {
    const id = item.id > 0 ? `#${item.id} ` : "";
    const line = `- ${id}${formatDay(item.updatedAt)} [${item.kind}] ${shorten(item.text, 180)}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return "";
  return `${header}\n${lines.join("\n")}`;
}
