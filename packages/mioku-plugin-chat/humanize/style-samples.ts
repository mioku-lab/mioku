import type { ChatDatabase } from "../db";
import type { ChatConfig } from "../types";
import { extractGroupIdFromSession } from "../utils/group-config";
import type { ChatConfigProvider } from "./index";

/** 明显不适合当风格样本的行：指令、链接、占位符、动作标记 */
const SKIP_RE =
  /^\s*[/／!！.]|https?:\/\/|www\.|\[CQ:|^\s*\[[^\]]{1,10}\]\s*$|^\s*\[(?:emotion|reply|at|poke|audio):/;

/** 至少要有一个文字或数字，纯表情和符号当不了样本 */
const HAS_TEXT_RE = /[\p{L}\p{N}]/u;

/** 群里已经用滥的句式，不再拿来做样本 */
const OVERUSED_RE =
  /(?:怎么又|又[^，。！？\s]{0,8}了|这不[^，。！？\s]{0,6}吗|也太[^，。！？\s]{0,8}了)/;

/** 样本长度窗口 */
const MIN_LEN = 1;
const MAX_LEN = 30;
/** 所有样本加起来不超过这个字数 */
const DEFAULT_BUDGET = 500;
/** 样本最多条数；配置再大也收在这里 */
const MAX_SAMPLES = 12;
/** 同一会话的样本短期复用，避免每轮重新查库、也避免风格漂移 */
const CACHE_TTL_MS = 2 * 60_000;

interface SampleCache {
  at: number;
  text: string;
}

export class ExpressionSampler {
  private readonly cache = new Map<string, SampleCache>();

  constructor(
    private readonly db: ChatDatabase,
    private readonly getConfig: ChatConfigProvider,
  ) {}

  /**
   * 构造风格样本块。样本来自本群最近的普通发言，不再只取触发者，
   * 避免机器人跟着某一个人的口头禅走。
   */
  buildStyleSamples(sessionId: string): string {
    const key = String(sessionId || "").trim();
    if (!key) return "";

    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.text;

    const text = this.buildUncached(key);
    this.cache.set(key, { at: now, text });
    return text;
  }

  private buildUncached(sessionId: string): string {
    const cfg = this.getConfig(extractGroupIdFromSession(sessionId));
    const expression = cfg.expression;
    if (!expression?.enabled) return "";

    const lookback = Math.max(1, Number(expression.lookbackMessages) || 200);
    const sampleSize = Math.max(
      1,
      Math.min(MAX_SAMPLES, Number(expression.sampleSize) || MAX_SAMPLES),
    );

    let rows: Array<{ content: string; role?: string }> = [];
    try {
      rows = this.db.getMessages(sessionId, lookback);
    } catch {
      return "";
    }
    if (rows.length === 0) return "";

    const contents = rows
      .filter((row) => row.role !== "assistant")
      .map((row) => String(row.content ?? ""));
    if (contents.length === 0) return "";

    const picked = this.pickSamples(contents, sampleSize);
    if (picked.samples.length === 0) return "";
    return this.render(picked.samples, picked.median);
  }

  private pickSamples(
    contents: string[],
    sampleSize: number,
  ): { samples: string[]; median: number } {
    const usable: string[] = [];
    for (const raw of contents) {
      const text = raw.replace(/\s+/g, " ").trim();
      if (text.length < MIN_LEN || text.length > MAX_LEN) continue;
      if (!HAS_TEXT_RE.test(text)) continue;
      if (SKIP_RE.test(text)) continue;
      if (OVERUSED_RE.test(text)) continue;
      usable.push(text);
    }
    if (usable.length === 0) return { samples: [], median: 0 };

    const deduped = Array.from(new Set(usable));
    const sorted = deduped.sort((a, b) => a.length - b.length);

    const picked: string[] = [];
    let used = 0;
    const wanted = Math.min(sampleSize, sorted.length);
    const step =
      sorted.length > sampleSize && sampleSize > 1
        ? (sorted.length - 1) / (sampleSize - 1)
        : 0;
    for (let i = 0; i < wanted; i++) {
      const text = sorted[step > 0 ? Math.round(i * step) : i];
      if (picked.includes(text)) continue;
      if (used + text.length > DEFAULT_BUDGET) break;
      picked.push(text);
      used += text.length;
    }

    return { samples: picked, median: this.medianLength(usable) };
  }

  private render(samples: string[], median: number): string {
    const lines = [
      "<style_samples>",
      "下面是本群最近几条普通发言，只用来看长度和随意程度。",
      "不要复述、不要点评、不要模仿其中的具体说法。",
      ...samples.map((text) => `- ${text}`),
      `（本群中位长度是 ${median} 个字，保持在这个量级。）`,
      "</style_samples>",
    ];
    return lines.join("\n");
  }

  private medianLength(samples: string[]): number {
    if (samples.length === 0) return 0;
    const lengths = samples.map((text) => text.length).sort((a, b) => a - b);
    const mid = Math.floor(lengths.length / 2);
    return lengths.length % 2 === 0
      ? Math.round((lengths[mid - 1] + lengths[mid]) / 2)
      : lengths[mid];
  }
}

export type { ChatConfig };
