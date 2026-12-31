import type { MemoryKind } from "./types";

const KINDS = new Set<MemoryKind>([
  "fact",
  "event",
  "preference",
  "promise",
  "relation",
  "plan",
  "health",
  "other",
]);

export function normalizeMemoryKind(value: unknown): MemoryKind {
  const kind = String(value ?? "").trim().toLowerCase() as MemoryKind;
  return KINDS.has(kind) ? kind : "other";
}

/** chat 的细分类别映射到 agent 的长期记忆类别 */
export function memoryKindToAgent(kind: MemoryKind): string {
  switch (kind) {
    case "event":
    case "health":
      return "fact";
    case "promise":
      return "decision";
    case "relation":
      return "person";
    case "plan":
      return "project";
    case "fact":
    case "preference":
    case "other":
      return kind;
  }
}

/** agent 的记忆类别映射回 chat 的类别 */
export function agentKindToMemory(kind: string): MemoryKind {
  switch (kind) {
    case "project":
      return "plan";
    case "decision":
      return "promise";
    case "person":
      return "relation";
    case "environment":
      return "fact";
    case "fact":
    case "preference":
    case "other":
      return kind;
    default:
      return "other";
  }
}
