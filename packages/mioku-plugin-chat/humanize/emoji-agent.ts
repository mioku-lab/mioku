import * as path from "path";
import {
  getPluginDataDir,
  logger as globalLogger,
  type AIInstance,
  type Logger,
} from "mioku";
import type { ChatConfig, ChatMessage, TargetMessage } from "../types";
import { extractGroupIdFromSession } from "../utils/group-config";
import { extractJsonObject } from "../utils/json";
import { WORKING_MAX_TOKENS } from "../utils/model";
import { readField } from "../utils/record";
import type { ChatConfigProvider } from "./index";
import { StickerLibrary } from "../sticker/library";
import type { StickerEntry } from "../sticker/types";

export interface EmojiPickResult {
  success: boolean;
  emojiPath?: string;
  emojiDescription?: string;
  cleanedText: string;
  error?: string;
}

export interface EmojiSelectionContext {
  sessionId: string;
  botNickname: string;
  chatHistory: ChatMessage[];
  targetMessage: TargetMessage;
}

const STICKER_INTENT_LINE = /^\s*\[\]\s*$/;

export class EmojiAgent {
  private readonly library: StickerLibrary;
  private readonly logger: Logger;

  constructor(
    private readonly ai: AIInstance,
    private readonly getConfig: ChatConfigProvider,
    library?: StickerLibrary,
    logger?: Logger,
  ) {
    this.logger = logger ?? globalLogger;
    this.library =
      library ??
      new StickerLibrary({
        root: path.join(getPluginDataDir("chat"), "meme"),
        logger: this.logger,
      });
  }

  async init(): Promise<void> {
    await this.library.init();
  }

  getAvailableCharacters(): string[] {
    return this.library.getCharacters();
  }

  hasAvailableEmojis(
    configuredCharacters: string[] = [],
    selectedStickers: string[] = [],
    selectedFolders: string[] = [],
  ): boolean {
    return this.library.hasAny({
      characters: configuredCharacters,
      stickers: selectedStickers,
      folders: selectedFolders,
    });
  }

  hasStickerIntent(text: string): boolean {
    return String(text || "")
      .split(/\r?\n/)
      .some((line) => STICKER_INTENT_LINE.test(line));
  }

  cleanStickerIntent(text: string): string {
    return String(text || "")
      .split(/\r?\n/)
      .filter((line) => !STICKER_INTENT_LINE.test(line))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  async processStickerResponse(
    aiResponseText: string,
    context: EmojiSelectionContext,
  ): Promise<EmojiPickResult> {
    const cleanedText = this.cleanStickerIntent(aiResponseText);
    if (!this.hasStickerIntent(aiResponseText)) {
      return { success: false, cleanedText, error: "No sticker intent found" };
    }

    const cfg = this.getConfig(extractGroupIdFromSession(context.sessionId));
    if (!cfg.emoji?.enabled) {
      return { success: false, cleanedText, error: "Emoji disabled" };
    }

    const filter = {
      characters: cfg.emoji.characters || [],
      stickers: cfg.emoji.stickers || [],
      folders: cfg.emoji.folders || [],
    };
    const query = [cleanedText, context.targetMessage.content]
      .filter(Boolean)
      .join(" ");
    let results = await this.library.search(query, { ...filter, limit: 20 });
    if (results.length === 0) {
      const entries = this.library.filterEntries(
        this.library.getEntriesSync(),
        filter,
      );
      results = entries.slice(0, 50).map((entry) => ({ entry, score: 0 }));
    }
    if (results.length === 0) {
      return { success: false, cleanedText, error: "No stickers available" };
    }

    const candidates = results.map((result) => result.entry);
    const selected =
      candidates.length === 1
        ? candidates[0]
        : await this.selectByAI(candidates, context, cleanedText, cfg);
    if (!selected) {
      return { success: false, cleanedText, error: "Sticker selection failed" };
    }

    return {
      success: true,
      emojiPath: selected.path,
      emojiDescription: selected.label,
      cleanedText,
    };
  }

  async selectForPassiveReply(
    replyText: string,
    context: EmojiSelectionContext,
    cfg: ChatConfig,
  ): Promise<EmojiPickResult | null> {
    if (!cfg.emoji?.enabled || !cfg.emoji.autoSend?.enabled) return null;

    const filter = {
      characters: cfg.emoji.characters || [],
      stickers: cfg.emoji.stickers || [],
      folders: cfg.emoji.folders || [],
    };
    if (!this.library.hasAny(filter)) return null;

    let query = replyText;
    if (cfg.emoji.autoSend.modelAnalysis) {
      const analysis = await this.analyzeQuery(replyText, context, cfg);
      if (analysis) {
        query = [analysis.query, ...analysis.emotions]
          .filter(Boolean)
          .join(" ");
      }
    }

    const results = await this.library.search(query, { ...filter, limit: 10 });
    if (results.length === 0) return null;

    const selected = results[0].entry;
    return {
      success: true,
      emojiPath: selected.path,
      emojiDescription: selected.label,
      cleanedText: replyText,
    };
  }

  private async analyzeQuery(
    replyText: string,
    context: EmojiSelectionContext,
    cfg: ChatConfig,
  ): Promise<{ query: string; emotions: string[] } | null> {
    const history = context.chatHistory
      .slice(-10)
      .map((message) => {
        const speaker =
          message.role === "assistant"
            ? context.botNickname
            : message.userName || String(message.userId || "User");
        return `${speaker}: ${message.content}`;
      })
      .join("\n");
    const systemPrompt = `You extract search keywords for a local sticker library.
Read the bot's draft reply and the recent conversation. Describe the emotion, attitude, or social scene the reply expresses with 1-4 short Chinese keywords and up to 3 emotion labels.
Return only JSON: {"query":"关键词 关键词","emotions":["emotion"]}`;
    const userPrompt = `Recent conversation:
${history || "(no earlier messages)"}

Current message from ${context.targetMessage.userName}:
${context.targetMessage.content}

Draft reply from ${context.botNickname}:
${replyText}

Return the search keywords and emotion labels.`;

    try {
      const response = await this.ai.complete({
        model: cfg.workingModel || cfg.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: WORKING_MAX_TOKENS,
      });
      const result = extractJsonObject(response.content || "");
      const query = readField(result, "query");
      const rawEmotions = readField(result, "emotions");
      if (typeof query !== "string" || !query.trim()) return null;
      const emotions = Array.isArray(rawEmotions)
        ? rawEmotions
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 3)
        : [];
      return { query: query.trim(), emotions };
    } catch (err) {
      this.logger.warn(`[emoji-agent] Query analysis failed: ${err}`);
      return null;
    }
  }

  private async selectByAI(
    candidates: StickerEntry[],
    context: EmojiSelectionContext,
    assistantReply: string,
    cfg: ChatConfig,
  ): Promise<StickerEntry | null> {
    const persona = String(cfg.persona || "").trim();
    const candidateList = candidates
      .map((candidate, index) => {
        const overlay = candidate.metadata?.overlayText;
        const overlayPart = overlay ? `（图上文字：${overlay}）` : "";
        return `${index + 1}. [${candidate.character}] ${candidate.label}${overlayPart}`;
      })
      .join("\n");
    const history = context.chatHistory
      .slice(-20)
      .map((message) => {
        const speaker =
          message.role === "assistant"
            ? context.botNickname
            : message.userName || String(message.userId || "User");
        return `${speaker}: ${message.content}`;
      })
      .join("\n");

    const systemPrompt = `You are the sticker selection sub-agent for ${context.botNickname}.
${persona ? `Identity and persona of ${context.botNickname}:\n${persona}\n` : ""}
The main chat agent has decided to send one sticker in this turn. Select the single sticker that best expresses what ${context.botNickname} intends to communicate.

Rules:
- Use only the conversation context, the current draft reply, and the sticker metadata below.
- Do not invent visual details beyond the metadata.
- The available stickers are already filtered by the configured character list.
- Return exactly one valid 1-based index as JSON.

Available stickers:
${candidateList}

Response format:
{"selectedIndex":1,"reason":"brief reason"}`;
    const userPrompt = `Recent conversation:
${history || "(no earlier messages)"}

Current message from ${context.targetMessage.userName}:
${context.targetMessage.content}

Current draft reply from ${context.botNickname}:
${assistantReply || "(sticker only)"}

Choose the most contextually appropriate sticker for ${context.botNickname} to send now.`;

    try {
      const response = await this.ai.complete({
        model: cfg.workingModel || cfg.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: WORKING_MAX_TOKENS,
      });
      const result = extractJsonObject(response.content || "");
      const selectedIndex = readField(result, "selectedIndex");
      if (
        typeof selectedIndex !== "number" ||
        !Number.isInteger(selectedIndex) ||
        selectedIndex < 1 ||
        selectedIndex > candidates.length
      ) {
        this.logger.warn("[emoji-agent] Invalid sticker selection response");
        return null;
      }

      const selected = candidates[selectedIndex - 1];
      this.logger.debug(
        `[emoji-agent] Selected [${selected.character}] ${selected.label}: ${String(readField(result, "reason") || "")}`,
      );
      return selected;
    } catch (err) {
      this.logger.warn(`[emoji-agent] Sticker selection failed: ${err}`);
      return null;
    }
  }
}
