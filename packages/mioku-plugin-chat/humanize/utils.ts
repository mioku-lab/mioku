import type { ChatConfig } from "../types";

/** 同一个会话里保持一种回复风格，避免每轮切人格 */
const STYLE_TTL_MS = 45 * 60_000;

interface StyleState {
  style: string;
  until: number;
}

const styleStates = new Map<string, StyleState>();

export function pickReplyStyle(config: ChatConfig, sessionId?: string): string {
  const { replyStyle } = config;
  if (!replyStyle) return "";

  const key = String(sessionId || "").trim();
  if (!key) return chooseReplyStyle(config);

  const now = Date.now();
  const cached = styleStates.get(key);
  if (cached && now < cached.until) return cached.style;

  const style = chooseReplyStyle(config);
  styleStates.set(key, { style, until: now + STYLE_TTL_MS });
  return style;
}

function chooseReplyStyle(config: ChatConfig): string {
  const { replyStyle } = config;
  if (!replyStyle) return "";

  const base = replyStyle.baseStyle || "";
  const styles = replyStyle.multipleStyles || [];
  const prob = replyStyle.multipleProbability ?? 0;

  if (styles.length > 0 && prob > 0 && Math.random() < prob) {
    const picked = styles[Math.floor(Math.random() * styles.length)];
    return base ? `${base}\n随机风格：${picked}` : picked;
  }
  return base;
}
