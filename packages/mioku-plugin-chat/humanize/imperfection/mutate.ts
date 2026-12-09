import {
  CHAR_TYPOS,
  DUP_CANDIDATES,
  DROP_CANDIDATES,
  EXTRA_TYPO_WORDS,
  PHRASE_TYPOS,
  SKIP_LINE_RE,
  SKIP_MESSAGE_RE,
  SWAP_CANDIDATES,
} from "./dictionary";

export type TypoKind =
  | "phrase"
  | "char"
  | "drop"
  | "duplicate"
  | "swap"
  | "latin";

export interface TypoMistake {
  kind: TypoKind;
  /** 正确的字或词，直接补发出去 */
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
  kind: TypoKind;
  fragment: string;
  weight: number;
}

const VISIBLE_RE = /[\p{L}\p{N}]/u;
const MUTABLE_RE = /[\u4e00-\u9fff]|[A-Za-z]{4,}/;
const LATIN_RUN_RE = /[A-Za-z]+/g;
const COMMON_WORDS = new Set<string>([
  ...PHRASE_TYPOS.map(([from]) => from),
  ...EXTRA_TYPO_WORDS,
]);

/** 按概率给一条即将发出的消息植入一个错字 */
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
    const picked = pickWeighted(candidates, rng);
    const nextLines = [...lines];
    nextLines[index] = picked.line;
    return {
      text: nextLines.join("\n"),
      mistake: { kind: picked.kind, fragment: picked.fragment },
    };
  }

  return { text };
}

function buildCandidates(line: string, rng: () => number): Candidate[] {
  const chars = Array.from(line);
  const covered = new Set<number>();
  const candidates: Candidate[] = [];

  for (const [from, to] of PHRASE_TYPOS) {
    const fromChars = Array.from(from);
    const toChars = Array.from(to);
    for (let i = 0; i <= chars.length - fromChars.length; i += 1) {
      if (!matchesAt(chars, fromChars, i)) continue;
      markCovered(covered, i, i + fromChars.length);
      const next = [
        ...chars.slice(0, i),
        ...toChars,
        ...chars.slice(i + fromChars.length),
      ];
      candidates.push({
        line: next.join(""),
        kind: "phrase",
        fragment: from,
        weight: 5,
      });
    }
  }

  for (let i = 0; i < chars.length; i += 1) {
    if (covered.has(i)) continue;
    const alternatives = CHAR_TYPOS[chars[i]];
    if (!alternatives || alternatives.length === 0) continue;
    const replacement = alternatives[Math.floor(rng() * alternatives.length)];
    const next = [...chars];
    next[i] = replacement;
    candidates.push({
      line: next.join(""),
      kind: "char",
      fragment: charFragment(chars, i),
      weight: 3,
    });
  }

  for (let i = 0; i < chars.length; i += 1) {
    if (covered.has(i)) continue;
    if (!DROP_CANDIDATES.has(chars[i])) continue;
    const next = [...chars];
    next.splice(i, 1);
    candidates.push({
      line: next.join(""),
      kind: "drop",
      fragment: chars[i],
      weight: 1,
    });
  }

  for (let i = 0; i < chars.length; i += 1) {
    if (covered.has(i)) continue;
    if (i === 0 || !DUP_CANDIDATES.has(chars[i])) continue;
    const next = [...chars];
    next.splice(i + 1, 0, chars[i]);
    candidates.push({
      line: next.join(""),
      kind: "duplicate",
      fragment: charFragment(chars, i),
      weight: 0.75,
    });
  }

  for (let i = 0; i < chars.length - 1; i += 1) {
    if (covered.has(i) || covered.has(i + 1)) continue;
    const pair = chars[i] + chars[i + 1];
    if (!isCjk(chars[i]) || !isCjk(chars[i + 1])) continue;
    if (!SWAP_CANDIDATES.has(chars[i]) && !SWAP_CANDIDATES.has(chars[i + 1])) {
      continue;
    }
    const next = [...chars];
    next[i] = chars[i + 1];
    next[i + 1] = chars[i];
    candidates.push({
      line: next.join(""),
      kind: "swap",
      fragment: pair,
      weight: 0.75,
    });
  }

  for (const match of line.matchAll(LATIN_RUN_RE)) {
    const word = match[0];
    if (word.length < 4 || word === word.toUpperCase()) continue;
    const mutated = mutateLatin(word, rng);
    if (!mutated) continue;
    const start = match.index ?? 0;
    candidates.push({
      line: `${line.slice(0, start)}${mutated}${line.slice(start + word.length)}`,
      kind: "latin",
      fragment: word,
      weight: 2,
    });
  }

  return candidates;
}

function mutateLatin(word: string, rng: () => number): string | null {
  const chars = Array.from(word);
  const roll = rng();
  if (roll < 0.5) {
    const i = Math.floor(rng() * (chars.length - 1));
    [chars[i], chars[i + 1]] = [chars[i + 1], chars[i]];
    return chars.join("");
  }
  if (roll < 0.8) {
    const i = 1 + Math.floor(rng() * (chars.length - 1));
    chars.splice(i, 1);
    return chars.join("");
  }
  const i = Math.floor(rng() * chars.length);
  chars.splice(i, 0, chars[i]);
  return chars.join("");
}

function charFragment(chars: string[], index: number): string {
  const current = chars[index];
  const left = index > 0 ? chars[index - 1] : "";
  const right = index < chars.length - 1 ? chars[index + 1] : "";
  const rightPair = `${current}${right}`;
  if (isCjk(current) && isCjk(right) && COMMON_WORDS.has(rightPair)) {
    return rightPair;
  }
  const leftPair = `${left}${current}`;
  if (isCjk(left) && isCjk(current) && COMMON_WORDS.has(leftPair)) {
    return leftPair;
  }
  return current;
}

function matchesAt(chars: string[], target: string[], at: number): boolean {
  for (let i = 0; i < target.length; i += 1) {
    if (chars[at + i] !== target[i]) return false;
  }
  return true;
}

function markCovered(covered: Set<number>, from: number, to: number): void {
  for (let i = from; i < to; i += 1) covered.add(i);
}

function visibleLength(line: string): number {
  let count = 0;
  for (const char of line) {
    if (VISIBLE_RE.test(char)) count += 1;
  }
  return count;
}

function isCjk(char: string): boolean {
  return /[\u4e00-\u9fff]/.test(char);
}

function shuffle<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}

function pickWeighted(items: Candidate[], rng: () => number): Candidate {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let roll = rng() * total;
  for (const item of items) {
    roll -= item.weight;
    if (roll <= 0) return item;
  }
  return items[items.length - 1];
}
