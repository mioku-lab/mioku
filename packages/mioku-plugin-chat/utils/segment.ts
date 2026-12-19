import { isRecord } from "./record";

/** 段上平铺的字段（旧适配器写法） */
export function segTop(seg: unknown, key: string): unknown {
  return isRecord(seg) ? seg[key] : undefined;
}

/** 段 data 里的字段 */
export function segData(seg: unknown, key: string): unknown {
  return isRecord(seg) && isRecord(seg.data) ? seg.data[key] : undefined;
}

/** 平铺字段优先，其次 data 字段 */
export function segField(seg: unknown, key: string): unknown {
  return segTop(seg, key) || segData(seg, key);
}

export function segUrl(seg: unknown): string | undefined {
  const url = segField(seg, "url");
  return url ? String(url) : undefined;
}

const MD5_ONLY = /^[0-9a-f]{32}$/i;
const MD5_BASENAME = /^([0-9a-f]{32})(?:\.[a-z0-9]+)?$/i;
const MD5_FIELD_KEYS = ["md5", "fileMd5", "file_md5"] as const;
const IMAGE_NAME_FIELD_KEYS = ["file", "name", "filename"] as const;

/** 平台自带的图片 md5（OneBot 的 file 常为 MD5.jpg，icqq 有 md5 字段） */
export function segImageHash(seg: unknown): string | undefined {
  for (const key of MD5_FIELD_KEYS) {
    const value = segField(seg, key);
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (MD5_ONLY.test(trimmed)) return trimmed.toLowerCase();
    }
  }
  for (const key of IMAGE_NAME_FIELD_KEYS) {
    const value = segField(seg, key);
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || /^(?:https?:\/\/|data:|base64:\/\/)/i.test(trimmed)) {
      continue;
    }
    const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
    const match = base.match(MD5_BASENAME);
    if (match) return match[1].toLowerCase();
  }
  return undefined;
}

/** 文本段正文 */
export function segText(seg: unknown): string {
  return String(segData(seg, "text") ?? segTop(seg, "text") ?? "");
}

/** @ 段的目标账号，兼容 qq / id / user_id 写法 */
export function segAtTarget(seg: unknown): unknown {
  return (
    segTop(seg, "qq") ||
    segData(seg, "qq") ||
    segData(seg, "id") ||
    segData(seg, "user_id")
  );
}
