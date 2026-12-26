import {
  consumeCompleteStreamUnits,
  isQuoteMarkerOnlyUnit,
} from "../media/markdown-message";
import { cleanStreamSegment, createThinkTagStreamFilter } from "./reply-text";
import { normalizeLiteralNewlines } from "../text/newlines";

function expandStreamUnit(unit: string): string[] {
  if (unit.includes("<MARKDOWN>")) {
    return [normalizeLiteralNewlines(unit)];
  }
  const lines = normalizeLiteralNewlines(unit)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const merged: string[] = [];
  let pendingQuotes: string[] = [];
  for (const line of lines) {
    if (isQuoteMarkerOnlyUnit(line)) {
      pendingQuotes.push(line);
      continue;
    }
    merged.push(
      pendingQuotes.length ? [...pendingQuotes, line].join("\n") : line,
    );
    pendingQuotes = [];
  }
  if (pendingQuotes.length) merged.push(pendingQuotes.join("\n"));
  return merged;
}

export interface ReplyStream {
  /** 模型的增量文本 */
  push(delta: string): Promise<void>;
  /** 模型输出结束，冲刷缓冲 */
  end(): Promise<void>;
  /** 已经发出的消息 */
  readonly sent: readonly string[];
}

/** 把流式增量切成完整的消息单元，每凑齐一条就交给 emit 发出 */
export function createReplyStream(
  emit: (
    text: string,
    unitIndex: number,
    sentIndex: number,
  ) => Promise<string | void>,
): ReplyStream {
  const thinkFilter = createThinkTagStreamFilter();
  const sent: string[] = [];
  let buffer = "";
  let unitIndex = 0;
  let pendingQuoteMarkers: string[] = [];
  // 增量可能并发到达，串行化以免重复记录下标和乱序发送
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };

  const emitUnit = async (unit: string): Promise<void> => {
    const index = unitIndex++;
    const text = normalizeLiteralNewlines(cleanStreamSegment(unit));
    if (!text || text === "---") return;
    const sentText = (await emit(text, index, sent.length)) || text;
    sent.push(sentText);
  };

  const flush = async (force: boolean): Promise<void> => {
    while (true) {
      const { units, rest } = consumeCompleteStreamUnits(buffer, force);
      buffer = rest;
      if (units.length === 0) break;

      for (const unit of units) {
        if (!unit.trim()) continue;
        // 单独一行的引用标记并到下一条
        if (isQuoteMarkerOnlyUnit(unit)) {
          pendingQuoteMarkers.push(unit.trim());
          continue;
        }
        const merged = pendingQuoteMarkers.length
          ? [...pendingQuoteMarkers, unit].join("\n")
          : unit;
        pendingQuoteMarkers = [];
        for (const messageUnit of expandStreamUnit(merged)) {
          await emitUnit(messageUnit);
        }
      }

      if (!force) break;
    }
    if (force) pendingQuoteMarkers = [];
  };

  return {
    sent,
    push(delta) {
      return enqueue(async () => {
        buffer += thinkFilter.push(delta, false);
        await flush(false);
      });
    },
    end() {
      return enqueue(async () => {
        buffer += thinkFilter.push("", true);
        await flush(true);
      });
    },
  };
}
