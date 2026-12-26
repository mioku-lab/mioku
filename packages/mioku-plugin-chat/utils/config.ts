import type { AmbientReplyConfig, ProactiveConfig } from "../types";
import { isRecord, type UnknownRecord } from "./record";

function mergeRecords(defaults: object, overrides: unknown): UnknownRecord {
  const result: UnknownRecord = {};

  for (const [key, value] of Object.entries(defaults)) {
    if (isRecord(value)) {
      result[key] = mergeRecords(value, {});
    } else if (Array.isArray(value)) {
      result[key] = [...value];
    } else {
      result[key] = value;
    }
  }

  if (!isRecord(overrides)) return result;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) continue;
    if (isRecord(value)) {
      const baseValue = result[key];
      result[key] = mergeRecords(isRecord(baseValue) ? baseValue : {}, value);
    } else if (Array.isArray(value)) {
      result[key] = [...value];
    } else {
      result[key] = value;
    }
  }

  return result;
}

/** 深合并：对象递归，数组整体替换，null/undefined 不覆盖 */
export function mergeChatConfig<T extends object>(
  defaults: T,
  overrides: unknown,
): T {
  // 覆盖值来自配置文件，结构以默认值为准
  return mergeRecords(defaults, overrides) as T;
}

export function normalizeIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(
      input
        .map((item) => String(item ?? "").trim())
        .filter((id) => id.length > 0),
    ),
  );
}

/** 兼容旧字段 imageAnalysisBlacklistUsers */
export function normalizeMediaAnalysisBlacklist(config: object): string[] {
  const current = isRecord(config)
    ? config.mediaAnalysisBlacklistUsers
    : undefined;
  const legacy = isRecord(config)
    ? config.imageAnalysisBlacklistUsers
    : undefined;
  const source =
    legacy !== undefined && Array.isArray(current) && current.length === 0
      ? legacy
      : (current ?? legacy);
  return normalizeIdList(source);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return Math.floor(clampNumber(value, min, max, fallback));
}

/** 主动消息配置：保留用户显式开关，数值做范围收敛 */
export function normalizeProactiveConfig(
  input: unknown,
  fallback: ProactiveConfig,
): ProactiveConfig {
  const raw = isRecord(input) ? input : {};
  const minIdle = clampNumber(
    raw.minIdleMinutes,
    5,
    1440,
    fallback.minIdleMinutes,
  );
  const maxIdle = clampNumber(
    raw.maxIdleMinutes,
    minIdle,
    7 * 1440,
    Math.max(fallback.maxIdleMinutes, minIdle),
  );
  const quietHours = String(raw.quietHours ?? fallback.quietHours).trim();
  return {
    enabled: Boolean(raw.enabled),
    groups: normalizeIdList(raw.groups),
    minIdleMinutes: minIdle,
    maxIdleMinutes: maxIdle,
    quietHours: /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(quietHours)
      ? quietHours
      : "",
    maxUnanswered: clampInt(raw.maxUnanswered, 1, 5, fallback.maxUnanswered),
  };
}

/** 非唤醒接话配置：只保留开关与目标群 */
export function normalizeAmbientConfig(
  input: unknown,
  fallback: AmbientReplyConfig,
): AmbientReplyConfig {
  const raw = isRecord(input) ? input : {};
  return {
    enabled: Boolean(raw.enabled ?? fallback.enabled),
    groups: normalizeIdList(raw.groups),
  };
}
