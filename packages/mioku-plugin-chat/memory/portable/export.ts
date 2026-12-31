import type { MemberProfile, MemoryItem } from "../types";
import type {
  AstrbotMemoryExport,
  AstrbotMemoryRecord,
  MiokuMemoryExport,
  MemoryTransferFormat,
} from "./types";

function exportCreateTime(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0)
    return Math.floor(Date.now() / 1000);
  return Math.floor(timestamp > 1e12 ? timestamp / 1000 : timestamp);
}

function astrbotRecord(item: MemoryItem): AstrbotMemoryRecord {
  const groupId = String(item.groupId ?? "").trim();
  const userId = String(item.userId ?? "").trim();
  const sessionId = groupId
    ? `aiocqhttp:GroupMessage:${groupId}`
    : userId
      ? `aiocqhttp:FriendMessage:${userId}`
      : "unknown";
  const id = item.id
    ? `mioku:${groupId}:${item.id}`
    : `mioku:${groupId}:${item.createdAt}`;
  return {
    id,
    content: item.content,
    create_time: exportCreateTime(item.createdAt),
    session_id: sessionId,
    personality_id: "",
    ...(groupId ? { group_id: groupId } : {}),
    ...(userId ? { user_id: userId } : {}),
    ...(item.userName ? { user_name: item.userName } : {}),
    kind: item.kind,
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.quote ? { quote: item.quote } : {}),
    importance: item.importance,
    confidence: item.confidence,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
  };
}

export function buildMemoryExport(
  format: MemoryTransferFormat,
  items: MemoryItem[],
  profiles: MemberProfile[],
  now = Date.now(),
): MiokuMemoryExport | AstrbotMemoryExport {
  if (format === "astrbot") {
    return {
      format: "mnemosyne-memory-export",
      version: 1,
      exported_at: new Date(now).toISOString(),
      collection_name: "mioku_chat",
      records: items.filter((item) => item.content.trim()).map(astrbotRecord),
    };
  }
  return {
    format: "mioku-chat-memory",
    version: 1,
    exportedAt: new Date(now).toISOString(),
    items,
    profiles,
  };
}
