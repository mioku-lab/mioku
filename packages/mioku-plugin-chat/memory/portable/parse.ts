import type { MemoryKind } from "../types";
import type {
  ParsedMemoryImport,
  PortableMemoryItem,
  PortableMemoryProfile,
} from "./types";

type RawRecord = Record<string, unknown>;

interface CollectContext {
  groupId?: string;
  userId?: string;
  userName?: string;
  createdAt?: number;
  updatedAt?: number;
  sessionId?: string;
}

interface Collected {
  items: PortableMemoryItem[];
  profiles: PortableMemoryProfile[];
  invalid: number;
  skipped: number;
}

const CONTENT_KEYS = ["content", "text", "memory", "summary", "fact", "value"];
const GROUP_KEYS = [
  "groupId",
  "group_id",
  "group",
  "chat_id",
  "chatId",
  "session_group_id",
];
const USER_KEYS = [
  "userId",
  "user_id",
  "uid",
  "qq",
  "sender_id",
  "senderId",
  "author_id",
  "authorId",
  "target_id",
  "targetId",
];
const NAME_KEYS = [
  "userName",
  "user_name",
  "nickname",
  "sender_name",
  "author_name",
];
const SESSION_KEYS = ["session_id", "sessionId", "umo", "session"];
const CREATED_KEYS = [
  "createdAt",
  "created_at",
  "create_time",
  "created",
  "ts",
  "timestamp",
  "time",
];
const UPDATED_KEYS = [
  "updatedAt",
  "updated_at",
  "update_time",
  "updated",
  "modified_at",
];
const CONTAINER_KEYS = [
  "items",
  "memories",
  "records",
  "documents",
  "data",
  "results",
  "facts",
  "list",
  "entries",
  "files",
  "scopes",
];
const PROFILE_KEYS = ["profiles", "member_profiles", "memberProfiles"];
const SKIP_KEYS = new Set([
  "metadata",
  "meta",
  "format",
  "version",
  "exportedAt",
  "exported_at",
  "export_time",
  "counts",
  "excluded",
  "encoding",
  "plugin",
  "collection_name",
  "filters",
  "index",
  "session",
  "subject",
  "object",
  "evidence",
  "tags",
  "pagination",
  "total_count",
  "total_records",
  "header",
  "profiles",
  "member_profiles",
  "memberProfiles",
]);

function isRecord(value: unknown): value is RawRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const text = value.trim();
    return text || undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function readId(value: unknown): string | undefined {
  return readString(value);
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return value === 1;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

function readList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => readString(item))
      .filter((item): item is string => Boolean(item));
  }
  const text = readString(value);
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => readString(item))
          .filter((item): item is string => Boolean(item));
      }
    } catch {
      return [text];
    }
  }
  return [text];
}

function readJsonObject(value: unknown): RawRecord | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readMetadata(raw: RawRecord): RawRecord | undefined {
  const merged: RawRecord = {};
  let found = false;
  for (const key of ["metadata", "meta"]) {
    const parsed = readJsonObject(raw[key]);
    if (!parsed) continue;
    Object.assign(merged, parsed);
    found = true;
  }
  return found ? merged : undefined;
}

function pickString(
  raw: RawRecord,
  metadata: RawRecord | undefined,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = readString(raw[key]);
    if (value) return value;
  }
  if (metadata) {
    for (const key of keys) {
      const value = readString(metadata[key]);
      if (value) return value;
    }
  }
  return undefined;
}

function pickText(
  raw: RawRecord,
  metadata: RawRecord | undefined,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = readText(raw[key]);
    if (value) return value;
  }
  if (metadata) {
    for (const key of keys) {
      const value = readText(metadata[key]);
      if (value) return value;
    }
  }
  return undefined;
}

function pickNumber(
  raw: RawRecord,
  metadata: RawRecord | undefined,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = readNumber(raw[key]);
    if (value !== undefined) return value;
  }
  if (metadata) {
    for (const key of keys) {
      const value = readNumber(metadata[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function parseTime(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return Math.round(value < 1e11 ? value * 1000 : value);
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^[-+]?\d+(?:\.\d+)?$/.test(text)) return parseTime(Number(text));
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function pickTime(
  raw: RawRecord,
  metadata: RawRecord | undefined,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = parseTime(raw[key]);
    if (value !== undefined) return value;
  }
  if (metadata) {
    for (const key of keys) {
      const value = parseTime(metadata[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function parseSessionId(value: string): { groupId?: string; userId?: string } {
  const text = value.trim();
  if (!text) return {};
  const parts = text.split(":");
  if (parts.length >= 3) {
    const type = parts[1] ?? "";
    const target = parts.slice(2).join(":").trim();
    if (target) {
      if (/group/i.test(type)) return { groupId: target };
      if (/friend|private|direct/i.test(type)) return { userId: target };
    }
  }
  const legacy = text.match(
    /^(.+?)_(GroupMessage|FriendMessage|OtherMessage)_(.+?)(?:-[0-9a-f]{8})?$/i,
  );
  if (legacy) {
    const type = legacy[2] ?? "";
    const target = (legacy[3] ?? "").trim();
    if (target && /group/i.test(type)) return { groupId: target };
    if (target && /friend/i.test(type)) return { userId: target };
  }
  const group = text.match(/^group[:/](.+)$/i);
  if (group?.[1]) return { groupId: group[1].trim() };
  const friend = text.match(/^(?:private|friend)[:/](.+)$/i);
  if (friend?.[1]) return { userId: friend[1].trim() };
  return {};
}

function normalizeKind(value: string | undefined): MemoryKind {
  const lower = (value ?? "").toLowerCase();
  if (!lower) return "other";
  if (lower.includes("preference")) return "preference";
  if (lower.includes("promise")) return "promise";
  if (lower.includes("relation")) return "relation";
  if (lower.includes("health")) return "health";
  if (
    lower.includes("plan") ||
    lower.includes("task") ||
    lower.includes("todo")
  ) {
    return "plan";
  }
  if (
    lower.includes("event") ||
    lower.includes("episodic") ||
    lower.includes("timeline") ||
    lower.includes("conversation") ||
    lower.includes("passage")
  ) {
    return "event";
  }
  if (
    lower.includes("fact") ||
    lower.includes("identity") ||
    lower.includes("profile") ||
    lower.includes("personal") ||
    lower.includes("info")
  ) {
    return "fact";
  }
  return "other";
}

function normalizeImportance(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 3;
  if (value > 0 && value <= 1 && !Number.isInteger(value)) {
    return Math.min(5, Math.max(1, Math.round(1 + value * 4)));
  }
  return Math.min(5, Math.max(1, Math.round(value)));
}

function normalizeConfidence(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0.65;
  const normalized = value > 1 ? value / 100 : value;
  return Math.min(1, Math.max(0, normalized));
}

function isInactive(raw: RawRecord, metadata: RawRecord | undefined): boolean {
  if (readBoolean(raw.active) === false) return true;
  if (readBoolean(raw.forgotten) === true) return true;
  if (readBoolean(raw.deleted) === true) return true;
  for (const source of [raw, metadata]) {
    if (!source) continue;
    for (const key of ["lifecycle", "status", "state"]) {
      const value = readString(source[key]);
      if (
        value &&
        /forgotten|archived|deleted|expired|inactive|trash/i.test(value)
      ) {
        return true;
      }
    }
  }
  return false;
}

function recordContent(
  raw: RawRecord,
  metadata: RawRecord | undefined,
): { content: string; fromName: boolean } | undefined {
  const direct = pickText(raw, metadata, CONTENT_KEYS);
  if (direct) return { content: direct, fromName: false };
  const label = pickString(raw, metadata, [
    "_label",
    "label",
    "node_type",
    "type",
  ]);
  if (label && /fact|passage|memory/i.test(label)) {
    const name = readText(raw.name) ?? readText(metadata?.name);
    if (name) return { content: name, fromName: true };
  }
  return undefined;
}

function normalizeRecord(
  raw: RawRecord,
  context: CollectContext,
  now: number,
): PortableMemoryItem | "skip" | undefined {
  const metadata = readMetadata(raw);
  const content = recordContent(raw, metadata);
  if (!content) return undefined;
  if (isInactive(raw, metadata)) return "skip";

  const sessionObject = readJsonObject(raw.session);
  const sessionId =
    pickString(raw, metadata, SESSION_KEYS) ??
    readString(sessionObject?.umo) ??
    context.sessionId;
  const session = sessionId ? parseSessionId(sessionId) : {};
  const subject = readJsonObject(raw.subject);
  const groupId =
    pickString(raw, metadata, GROUP_KEYS) ?? session.groupId ?? context.groupId;
  const userId =
    pickString(raw, metadata, USER_KEYS) ??
    readId(subject?.id) ??
    session.userId ??
    context.userId;
  const userName =
    pickString(raw, metadata, NAME_KEYS) ??
    readString(subject?.name) ??
    (content.fromName ? undefined : readString(raw.name)) ??
    context.userName;
  const kind = normalizeKind(
    pickString(raw, metadata, [
      "kind",
      "memory_type",
      "category",
      "_label",
      "label",
      "type",
    ]),
  );
  const detail = pickText(raw, metadata, [
    "detail",
    "context",
    "note",
    "notes",
    "description",
    "evidence",
  ]);
  const quote = pickText(raw, metadata, [
    "quote",
    "original_quote",
    "original_text",
  ]);
  const createdAt =
    pickTime(raw, metadata, CREATED_KEYS) ?? context.createdAt ?? now;
  const updatedAt =
    pickTime(raw, metadata, UPDATED_KEYS) ?? context.updatedAt ?? createdAt;
  const sourceMessageIds = readList(
    raw.sourceMessageIds ??
      raw.source_message_ids ??
      raw.message_ids ??
      raw.messageIds ??
      metadata?.sourceMessageIds ??
      metadata?.source_message_ids ??
      metadata?.message_ids ??
      metadata?.messageIds,
  );
  const singleMessageId = readString(
    raw.message_id ?? raw.messageId ?? metadata?.message_id,
  );
  if (singleMessageId) sourceMessageIds.push(singleMessageId);
  const windowStartAt = pickTime(raw, metadata, [
    "windowStartAt",
    "window_start_at",
  ]);
  const windowEndAt = pickTime(raw, metadata, ["windowEndAt", "window_end_at"]);

  return {
    ...(groupId ? { groupId } : {}),
    ...(userId ? { userId } : {}),
    ...(userName ? { userName } : {}),
    kind,
    content: content.content,
    ...(detail ? { detail } : {}),
    ...(quote ? { quote } : {}),
    importance: normalizeImportance(
      pickNumber(raw, metadata, ["importance", "weight"]),
    ),
    confidence: normalizeConfidence(
      pickNumber(raw, metadata, ["confidence", "certainty"]),
    ),
    sourceMessageIds: Array.from(new Set(sourceMessageIds)),
    ...(windowStartAt !== undefined ? { windowStartAt } : {}),
    ...(windowEndAt !== undefined ? { windowEndAt } : {}),
    createdAt,
    updatedAt,
  };
}

function contextOf(raw: RawRecord, context: CollectContext): CollectContext {
  const metadata = readMetadata(raw);
  const sessionValue =
    pickString(raw, metadata, SESSION_KEYS) ??
    readString(raw.session) ??
    context.sessionId;
  const session = sessionValue ? parseSessionId(sessionValue) : {};
  const subject = readJsonObject(raw.subject);
  const sessionObject = readJsonObject(raw.session);
  const sessionUmo = readString(sessionObject?.umo);
  const nestedSession = sessionUmo ? parseSessionId(sessionUmo) : {};
  const scope = readString(raw.scope);
  const scopeKey = readString(raw.key);
  const keySession =
    scope === "session" && scopeKey ? parseSessionId(scopeKey) : {};
  return {
    groupId:
      pickString(raw, metadata, GROUP_KEYS) ??
      session.groupId ??
      nestedSession.groupId ??
      keySession.groupId ??
      context.groupId,
    userId:
      pickString(raw, metadata, USER_KEYS) ??
      readId(subject?.id) ??
      session.userId ??
      nestedSession.userId ??
      keySession.userId ??
      context.userId,
    userName:
      pickString(raw, metadata, NAME_KEYS) ??
      readString(subject?.name) ??
      context.userName,
    createdAt: pickTime(raw, metadata, CREATED_KEYS) ?? context.createdAt,
    updatedAt: pickTime(raw, metadata, UPDATED_KEYS) ?? context.updatedAt,
    sessionId: sessionValue ?? context.sessionId,
  };
}

function hasMemoryText(raw: RawRecord): boolean {
  for (const key of CONTENT_KEYS) {
    if (readText(raw[key])) return true;
  }
  return false;
}

function normalizeProfile(
  raw: RawRecord,
  now: number,
): PortableMemoryProfile | undefined {
  const metadata = readMetadata(raw);
  const userId =
    pickString(raw, metadata, USER_KEYS) ?? readId(raw.userId ?? raw.user_id);
  if (!userId) return undefined;
  const groupId = pickString(raw, metadata, GROUP_KEYS);
  const createdAt = pickTime(raw, metadata, CREATED_KEYS) ?? now;
  const updatedAt = pickTime(raw, metadata, UPDATED_KEYS) ?? createdAt;
  return {
    ...(groupId ? { groupId } : {}),
    userId,
    name: pickString(raw, metadata, ["name", "userName", "user_name"]) ?? "",
    aliases: readList(raw.aliases ?? metadata?.aliases),
    traits: readList(raw.traits ?? metadata?.traits),
    habits: readList(raw.habits ?? metadata?.habits),
    topics: readList(raw.topics ?? metadata?.topics),
    relations: readList(raw.relations ?? metadata?.relations),
    note: pickText(raw, metadata, ["note", "notes", "description"]) ?? "",
    messagesSeen: Math.max(
      0,
      Math.floor(readNumber(raw.messagesSeen ?? metadata?.messagesSeen) ?? 0),
    ),
    profileSeen: Math.max(
      0,
      Math.floor(readNumber(raw.profileSeen ?? metadata?.profileSeen) ?? 0),
    ),
    createdAt,
    updatedAt,
  };
}

function buildFactMap(value: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isRecord(item)) continue;
      const id = readString(item.id ?? item.fact_id ?? item.factId);
      const text = pickText(item, readMetadata(item), CONTENT_KEYS);
      if (id && text) map.set(id, text);
    }
    return map;
  }
  if (!isRecord(value)) return map;
  for (const [id, item] of Object.entries(value)) {
    if (typeof item === "string") {
      const text = item.trim();
      if (text) map.set(id, text);
      continue;
    }
    if (!isRecord(item)) continue;
    const text = pickText(item, readMetadata(item), CONTENT_KEYS);
    if (text) map.set(id, text);
  }
  return map;
}

function collectGraph(
  value: RawRecord,
  context: CollectContext,
  state: Collected,
  now: number,
  depth: number,
): void {
  const facts = buildFactMap(value.facts);
  const push = (raw: RawRecord, next: CollectContext): void => {
    const normalized = normalizeRecord(raw, next, now);
    if (normalized === "skip") state.skipped += 1;
    else if (normalized) state.items.push(normalized);
    else if (hasMemoryText(raw)) state.invalid += 1;
  };
  const nodes = Array.isArray(value.nodes) ? value.nodes : [];
  const pushNode = (data: RawRecord): void => {
    const factId = readString(data.fact_id ?? data.factId);
    const factText = factId ? facts.get(factId) : undefined;
    const raw = factText ? { ...data, content: factText } : data;
    push(raw, contextOf(data, context));
  };
  for (const node of nodes) {
    if (Array.isArray(node) && node.length >= 2 && isRecord(node[1])) {
      pushNode(node[1]);
    } else if (isRecord(node)) {
      pushNode(node);
    }
  }
  const edges = Array.isArray(value.edges) ? value.edges : [];
  for (const edge of edges) {
    if (!Array.isArray(edge) || edge.length < 3 || !isRecord(edge[2])) continue;
    const data = edge[2];
    const factId = readString(data.fact_id ?? data.factId);
    const factText = factId ? facts.get(factId) : undefined;
    push(
      factText ? { ...data, content: factText } : data,
      contextOf(data, context),
    );
  }
  if (value.facts) {
    collectPortable(value.facts, context, state, now, depth + 1);
  }
}

function collectPortable(
  value: unknown,
  context: CollectContext,
  state: Collected,
  now: number,
  depth: number,
): void {
  if (depth > 12 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPortable(item, context, state, now, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) return;

  const recordType = readString(value.record_type ?? value.recordType);
  if (recordType) {
    if (recordType === "header") return;
    if (recordType === "memory") {
      if (isRecord(value.data)) {
        collectPortable(value.data, context, state, now, depth + 1);
        return;
      }
    } else {
      return;
    }
  }

  if (
    Array.isArray(value.nodes) ||
    Array.isArray(value.edges) ||
    isRecord(value.facts)
  ) {
    collectGraph(value, context, state, now, depth);
    return;
  }

  const metadata = readMetadata(value);
  const content = recordContent(value, metadata);
  if (content) {
    const normalized = normalizeRecord(value, context, now);
    if (normalized === "skip") state.skipped += 1;
    else if (normalized) state.items.push(normalized);
    else state.invalid += 1;
    return;
  }

  const nextContext = contextOf(value, context);
  for (const key of PROFILE_KEYS) {
    if (!(key in value)) continue;
    const list = value[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const profile = normalizeProfile(item, now);
      if (profile) state.profiles.push(profile);
    }
  }

  let traversed = false;
  for (const key of CONTAINER_KEYS) {
    if (!(key in value)) continue;
    collectPortable(value[key], nextContext, state, now, depth + 1);
    traversed = true;
  }
  if (traversed) return;

  const entries = Object.entries(value).filter(
    ([key, item]) =>
      !SKIP_KEYS.has(key) && (isRecord(item) || Array.isArray(item)),
  );
  if (entries.length === 0) return;
  for (const [, item] of entries) {
    collectPortable(item, nextContext, state, now, depth + 1);
  }
}

function tryParseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function plainTextItems(lines: string[], now: number): PortableMemoryItem[] {
  return lines.map((line) => ({
    kind: "other",
    content: line,
    importance: 3,
    confidence: 0.65,
    sourceMessageIds: [],
    createdAt: now,
    updatedAt: now,
  }));
}

export function parseMemoryImport(content: string): ParsedMemoryImport {
  const now = Date.now();
  const text = content.replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("导入内容为空");
  const state: Collected = { items: [], profiles: [], invalid: 0, skipped: 0 };
  const parsed = tryParseJson(text);
  if (parsed !== undefined) {
    collectPortable(parsed, {}, state, now, 0);
  } else {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const parsedLines = lines.map((line) => tryParseJson(line));
    if (parsedLines.some((line) => line !== undefined)) {
      for (const line of parsedLines) {
        if (line === undefined) {
          state.invalid += 1;
          continue;
        }
        collectPortable(line, {}, state, now, 0);
      }
    } else if (text.startsWith("{") || text.startsWith("[")) {
      throw new Error("JSON 格式无效");
    } else {
      state.items.push(...plainTextItems(lines, now));
    }
  }

  if (
    state.items.length === 0 &&
    state.profiles.length === 0 &&
    state.invalid === 0 &&
    state.skipped === 0
  ) {
    throw new Error("没有找到可导入的记忆");
  }
  return {
    items: state.items,
    profiles: state.profiles,
    invalid: state.invalid,
    skipped: state.skipped,
  };
}
