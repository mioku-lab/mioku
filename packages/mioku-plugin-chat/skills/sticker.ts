import fs from "node:fs";
import type {
  AISkill,
  AITool,
  Logger,
  MessageSegment,
  MiokuContext,
} from "mioku";
import type { ChatConfigProvider, ChatTurnEvent } from "../types";
import type { StickerLibrary } from "../sticker/library";
import type { StickerEntry } from "../sticker/types";
import { resolveFaceId, suggestFaceNames } from "../sticker/face";
import {
  sendStickerToTarget,
  stickerImageSegment,
} from "../core/send/emoji";
import { isRecord } from "../utils/record";

interface StickerToolRuntime {
  ctx?: MiokuContext;
  event?: ChatTurnEvent;
  rawEvent?: ChatTurnEvent;
  markMediaSent?: () => void;
  hasMediaSent?: () => boolean;
}

interface CandidateState {
  entries: StickerEntry[];
}

interface StickerSkillDeps {
  library: StickerLibrary;
  getConfig: ChatConfigProvider;
  logger: Logger;
}

const candidateStates = new WeakMap<object, CandidateState>();

function eventOf(runtimeCtx: StickerToolRuntime | undefined): ChatTurnEvent | undefined {
  return runtimeCtx?.event ?? runtimeCtx?.rawEvent;
}

function groupIdOf(event: ChatTurnEvent | undefined): string | undefined {
  return event?.group_id == null ? undefined : String(event.group_id);
}

function readString(args: unknown, key: string): string | undefined {
  if (!isRecord(args)) return undefined;
  const value = args[key];
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
}

function readCandidateId(args: unknown): number | undefined {
  if (!isRecord(args)) return undefined;
  const raw = args.emoji_id;
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  return undefined;
}

async function sendSegments(
  ctx: MiokuContext,
  event: ChatTurnEvent,
  segments: MessageSegment[],
  logger: Logger,
): Promise<boolean> {
  try {
    if (event.reply) {
      try {
        await event.reply(segments);
        return true;
      } catch (error) {
        logger.warn(`[sticker] event.reply 发送失败，改用 bot 发送：${error}`);
      }
    }
    const bot = event.bot;
    if (!bot) return false;
    if (event.group_id != null) {
      await bot.sendMessage(
        { type: "group", group_id: String(event.group_id) },
        segments,
      );
      return true;
    }
    if (event.user_id != null) {
      await bot.sendMessage(
        { type: "private", user_id: String(event.user_id) },
        segments,
      );
      return true;
    }
    return false;
  } catch (error) {
    logger.warn(`[sticker] 发送表情失败：${error}`);
    return false;
  }
}

async function sendStickerImage(
  ctx: MiokuContext,
  event: ChatTurnEvent,
  path: string,
  logger: Logger,
): Promise<boolean> {
  const sent = await sendSegments(
    ctx,
    event,
    [stickerImageSegment(ctx, event.bot, `file://${path}`)],
    logger,
  );
  if (sent) return true;

  const bot =
    event.bot ??
    (event.self_id ? ctx.pickBot(String(event.self_id)) : undefined);
  if (!bot) return false;
  if (event.group_id != null) {
    return sendStickerToTarget(
      ctx,
      bot,
      { type: "group", group_id: String(event.group_id) },
      path,
    );
  }
  if (event.user_id != null) {
    return sendStickerToTarget(
      ctx,
      bot,
      { type: "private", user_id: String(event.user_id) },
      path,
    );
  }
  return false;
}

export function createStickerSkill(deps: StickerSkillDeps): AISkill {
  const { library, getConfig, logger } = deps;

  const searchTool: AITool = {
    name: "search_stickers",
    description:
      "搜索本地表情包，返回编号候选和图上文字、标签、适用场景。想用真实表情包回应时先调用它，再用 send_sticker 发送候选编号。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "想表达的情绪、台词或使用场景，例如：安慰刚加班的朋友",
        },
        reply: {
          type: "string",
          description: "可选，准备发送的回复文字；会和 query 一起用于检索",
        },
        character: {
          type: "string",
          description: "可选，只搜索指定角色文件夹",
        },
      },
      required: ["query"],
    },
    handler: async (args: unknown, runtimeCtx?: unknown) => {
      const rt = runtimeCtx as StickerToolRuntime | undefined;
      const ctx = rt?.ctx;
      const event = eventOf(rt);
      if (!ctx || !event) return "当前上下文不支持搜索表情包";
      candidateStates.delete(event);
      const cfg = getConfig(groupIdOf(event));
      if (!cfg.emoji?.enabled) return "表情包功能已关闭";
      const query = readString(args, "query");
      if (!query) return "缺少 query。请描述想表达的情绪、台词或场景。";
      const reply = readString(args, "reply");
      const character = readString(args, "character");

      const results = await library.search(
        [query, reply].filter(Boolean).join(" "),
        {
          characters: cfg.emoji.characters || [],
          stickers: cfg.emoji.stickers || [],
          folders: cfg.emoji.folders || [],
          character,
          limit: 5,
        },
      );
      if (results.length === 0) {
        return "未找到匹配的表情包。可以补充关键词重试，或直接用文字回复。";
      }

      const entries = results.map((result) => result.entry);
      candidateStates.set(event, { entries });
      const lines = ["可发送候选；核对台词和语气，再选择编号："];
      entries.forEach((entry, index) => {
        const metadata = entry.metadata;
        lines.push(
          `[${index + 1}] 角色：${entry.character} 分类：${metadata?.category || "未分类"}`,
        );
        if (metadata?.overlayText) lines.push(`    图上文字：${metadata.overlayText}`);
        if (metadata?.emotions?.length) {
          lines.push(`    情绪：${metadata.emotions.join("、")}`);
        }
        if (metadata?.tags?.length) lines.push(`    标签：${metadata.tags.join("、")}`);
        if (metadata?.scenes?.length) {
          lines.push(`    适合回应：${metadata.scenes.join("、")}`);
        }
        lines.push(`    描述：${metadata?.description || entry.name}`);
      });
      lines.push(
        "\n下一步调用 send_sticker(emoji_id=编号) 发送。编号仅对本次搜索有效。",
      );
      return lines.join("\n");
    },
  };

  const sendTool: AITool = {
    name: "send_sticker",
    description:
      "发送 search_stickers 返回的候选表情包。编号只对本次搜索有效；一轮回复最多发送一张。",
    parameters: {
      type: "object",
      properties: {
        emoji_id: {
          type: "integer",
          description: "search_stickers 返回的候选编号",
        },
      },
      required: ["emoji_id"],
    },
    handler: async (args: unknown, runtimeCtx?: unknown) => {
      const rt = runtimeCtx as StickerToolRuntime | undefined;
      const ctx = rt?.ctx;
      const event = eventOf(rt);
      if (!ctx || !event) return "当前上下文不支持发送表情包";
      if (rt?.hasMediaSent?.()) return "本轮已经发过表情，不要再发送。";
      const cfg = getConfig(groupIdOf(event));
      if (!cfg.emoji?.enabled) return "表情包功能已关闭";

      const state = candidateStates.get(event);
      if (!state) return "没有可用候选。请先调用 search_stickers 搜索。";
      const candidateId = readCandidateId(args);
      if (candidateId === undefined) {
        return "发送失败：emoji_id 需要是整数编号。";
      }
      if (candidateId < 1 || candidateId > state.entries.length) {
        return `发送失败：编号无效，可选范围 1-${state.entries.length}。`;
      }

      const entry = state.entries[candidateId - 1];
      if (!fs.existsSync(entry.path)) {
        candidateStates.delete(event);
        return "发送失败：表情包文件已丢失，请重新搜索。";
      }
      const allowed = library.filterEntries([entry], {
        characters: cfg.emoji.characters || [],
        stickers: cfg.emoji.stickers || [],
        folders: cfg.emoji.folders || [],
      });
      if (allowed.length === 0) return "发送失败：该表情包当前不可用。";

      const sent = await sendStickerImage(ctx, event, entry.path, logger);
      if (!sent) return "发送失败：没有可用的事件或 bot。";
      rt?.markMediaSent?.();
      candidateStates.delete(event);
      return `已发送表情包：${entry.label}`;
    },
  };

  const faceTool: AITool = {
    name: "send_face",
    description:
      "发送一个 QQ 小表情（如 旺柴、doge、捂脸、流泪）。只在想用 QQ 自带小表情表达情绪时调用；一轮回复最多发送一个表情。",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "QQ 表情名，例如：旺柴、doge、捂脸、流泪",
        },
      },
      required: ["name"],
    },
    handler: async (args: unknown, runtimeCtx?: unknown) => {
      const rt = runtimeCtx as StickerToolRuntime | undefined;
      const ctx = rt?.ctx;
      const event = eventOf(rt);
      if (!ctx || !event) return "当前上下文不支持发送 QQ 表情";
      if (rt?.hasMediaSent?.()) return "本轮已经发过表情，不要再发送。";
      const name = readString(args, "name");
      if (!name) return "缺少 name。请提供 QQ 表情名，例如 旺柴、doge、捂脸。";
      const faceId = resolveFaceId(name);
      if (faceId === undefined) {
        const suggestions = suggestFaceNames(name);
        return `未找到 QQ 表情「${name}」。可用示例：${suggestions.join("、")}`;
      }
      if (event.bot?.adapter === "qq-official") {
        return "当前平台不支持 QQ 小表情。";
      }
      const sent = await sendSegments(
        ctx,
        event,
        [ctx.segment.face(faceId)],
        logger,
      );
      if (!sent) return "发送失败：没有可用的事件或 bot。";
      rt?.markMediaSent?.();
      return `已发送 QQ 表情「${name}」(id=${faceId})`;
    },
  };

  return {
    name: "sticker",
    description: "搜索并发送本地表情包和 QQ 小表情。真实表情包/表情必须通过这里的工具发送。",
    permission: "member",
    tools: [searchTool, sendTool, faceTool],
  };
}
