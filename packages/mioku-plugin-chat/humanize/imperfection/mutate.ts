import { CHAR_TYPOS, SKIP_LINE_RE, SKIP_MESSAGE_RE } from "./dictionary";

export type TypoKind = "char";

export interface TypoMistake {
  kind: TypoKind;
  /** 正确的那个字，直接补发出去 */
  fragment: string;
}

export interface TypoResult {
  text: string;
  mistake?: TypoMistake;
}

export interface TypoOptions {
  minChars: number;
}

interface Candidate {
  line: string;
  fragment: string;
}

const VISIBLE_RE = /[\p{L}\p{N}]/u;
const MUTABLE_RE = /[\u4e00-\u9fff]/;

/** 按概率把一条即将发出的消息里的一个字换成音近错字 */
export function applyTypo(
  text: string,
  opts: TypoOptions,
  rng: () => number = Math.random,
): TypoResult {
  if (!text || SKIP_MESSAGE_RE.test(text)) return { text };

  const lines = text.split("\n");
  const targets: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || SKIP_LINE_RE.test(line)) continue;
    if (visibleLength(line) < opts.minChars) continue;
    if (!MUTABLE_RE.test(line)) continue;
    targets.push(i);
  }
  if (targets.length === 0) return { text };

  shuffle(targets, rng);
  for (const index of targets) {
    const candidates = buildCandidates(lines[index], rng);
    if (candidates.length === 0) continue;
    const picked = candidates[Math.floor(rng() * candidates.length)];
    if (!picked || picked.line === lines[index]) continue;
    const nextLines = [...lines];
    nextLines[index] = picked.line;
    return {
      text: nextLines.join("\n"),
      mistake: { kind: "char", fragment: picked.fragment },
    };
  }

  return { text };
}

function buildCandidates(line: string, rng: () => number): Candidate[] {
  const chars = Array.from(line);
  const candidates: Candidate[] = [];

  for (let i = 0; i < chars.length; i += 1) {
    const alternatives = CHAR_TYPOS[chars[i]];
    if (!alternatives || alternatives.length === 0) continue;
    const replacement = alternatives[Math.floor(rng() * alternatives.length)];
    if (!replacement || replacement === chars[i]) continue;
    const next = [...chars];
    next[i] = replacement;
    candidates.push({
      line: next.join(""),
      fragment: chars[i],
    });
  }

  return candidates;
}

function visibleLength(line: string): number {
  let count = 0;
  for (const char of line) {
    if (VISIBLE_RE.test(char)) count += 1;
  }
  return count;
}

function shuffle<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}
