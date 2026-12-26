import * as path from "path";
import {
  getPluginDataDir,
  logger as globalLogger,
  type AIInstance,
  type Logger,
} from "mioku";
import type { ChatConfig, ChatMessage, TargetMessage } from "../types";
import { extractJsonObject } from "../utils/json";
import { WORKING_MAX_TOKENS } from "../utils/model";
import { readField } from "../utils/record";
import { StickerLibrary } from "../sticker/library";

export interface EmojiPickResult {
  success: boolean;
  emojiPath?: string;
  emojiLabel?: string;
}

export interface EmojiSelectionContext {
  sessionId: string;
  botNickname: string;
  chatHistory: ChatMessage[];
  targetMessage: TargetMessage;
}

export class EmojiAgent {
  private readonly library: StickerLibrary;
  private readonly logger: Logger;

  constructor(
    private readonly ai: AIInstance,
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
      emojiLabel: selected.label,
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
}
