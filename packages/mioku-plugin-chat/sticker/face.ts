import { QQ_FACE_MAP } from "./face-map";

const COMMON_FACES = [
  "微笑",
  "撇嘴",
  "流泪",
  "doge",
  "旺柴",
  "捂脸",
  "开心",
  "亲亲",
  "偷笑",
  "大哭",
];

const lowerFaceMap = new Map(
  Object.entries(QQ_FACE_MAP).map(([name, id]) => [name.toLowerCase(), id]),
);

export function normalizeFaceName(name: string): string {
  return String(name || "")
    .trim()
    .replace(/^[\[【]\s*/, "")
    .replace(/\s*[\]】]$/, "")
    .trim();
}

export function resolveFaceId(name: string): number | undefined {
  const normalized = normalizeFaceName(name);
  if (!normalized) return undefined;
  if (/^\d+$/.test(normalized)) return Number(normalized);
  return QQ_FACE_MAP[normalized] ?? lowerFaceMap.get(normalized.toLowerCase());
}

export function suggestFaceNames(query: string, limit = 8): string[] {
  const normalized = normalizeFaceName(query).toLowerCase();
  if (!normalized) return COMMON_FACES.slice(0, limit);

  const matches = Object.keys(QQ_FACE_MAP).filter((name) => {
    const lower = name.toLowerCase();
    return lower.includes(normalized) || normalized.includes(lower);
  });
  if (matches.length > 0) return matches.slice(0, limit);
  return COMMON_FACES.slice(0, limit);
}
