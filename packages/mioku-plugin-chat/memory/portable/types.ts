import type { MemberProfile, MemoryItem, MemoryKind } from "../types";

export type MemoryTransferFormat = "mioku" | "astrbot";

export interface PortableMemoryItem {
  groupId?: string;
  userId?: string;
  userName?: string;
  kind: MemoryKind;
  content: string;
  detail?: string;
  quote?: string;
  importance: number;
  confidence: number;
  sourceMessageIds: string[];
  windowStartAt?: number;
  windowEndAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PortableMemoryProfile {
  groupId?: string;
  userId: string;
  name: string;
  aliases: string[];
  traits: string[];
  habits: string[];
  topics: string[];
  relations: string[];
  note: string;
  messagesSeen: number;
  profileSeen: number;
  createdAt: number;
  updatedAt: number;
}

export interface ParsedMemoryImport {
  items: PortableMemoryItem[];
  profiles: PortableMemoryProfile[];
  invalid: number;
  skipped: number;
}

export interface MemoryImportResult {
  added: number;
  skipped: number;
  invalid: number;
  missingGroup: number;
  profiles: number;
}

export interface MiokuMemoryExport {
  format: "mioku-chat-memory";
  version: 1;
  exportedAt: string;
  items: MemoryItem[];
  profiles: MemberProfile[];
}

export interface AstrbotMemoryRecord {
  id: string;
  content: string;
  create_time: number;
  session_id: string;
  personality_id: string;
  group_id?: string;
  user_id?: string;
  user_name?: string;
  kind?: MemoryKind;
  detail?: string;
  quote?: string;
  importance?: number;
  confidence?: number;
  created_at?: number;
  updated_at?: number;
}

export interface AstrbotMemoryExport {
  format: "mnemosyne-memory-export";
  version: 1;
  exported_at: string;
  collection_name: string;
  records: AstrbotMemoryRecord[];
}

export type MemoryExport = MiokuMemoryExport | AstrbotMemoryExport;
