export { EmojiAgent } from "./emoji-agent";
export { EmotionAgent } from "./emotion-agent";
export { TopicTracker } from "./topic";
export { ExpressionSampler } from "./style-samples";
export { pickReplyStyle } from "./utils";
export { ImperfectionAgent } from "./imperfection";
export type { AppliedImperfection, ImperfectionPlan } from "./imperfection";
export {
  buildPseudoHumanSection,
  isPseudoHumanEnabled,
  PSEUDO_HUMAN_GUIDE,
} from "./pseudo-human";

import type { AIInstance, Logger } from "mioku";
import type { ChatConfigProvider } from "../types";
import type { ChatDatabase } from "../db";
import type { StickerLibrary } from "../sticker/library";
import { EmojiAgent } from "./emoji-agent";
import { EmotionAgent } from "./emotion-agent";
import { TopicTracker } from "./topic";
import { ExpressionSampler } from "./style-samples";
import { ImperfectionAgent } from "./imperfection";

export type { ChatConfigProvider };

/**
 * 拟人引擎
 */
export class HumanizeEngine {
  readonly topicTracker: TopicTracker;
  readonly emotionAgent: EmotionAgent;
  readonly emojiAgent: EmojiAgent;
  readonly expressionSampler: ExpressionSampler;
  readonly imperfection: ImperfectionAgent;

  constructor(
    workAI: AIInstance,
    db: ChatDatabase,
    configProvider: ChatConfigProvider,
    stickerLibrary?: StickerLibrary,
    logger?: Logger,
  ) {
    this.topicTracker = new TopicTracker(workAI, configProvider, db);
    this.emotionAgent = new EmotionAgent(workAI, configProvider);
    this.emojiAgent = new EmojiAgent(workAI, configProvider, stickerLibrary, logger);
    this.expressionSampler = new ExpressionSampler(db, configProvider);
    this.imperfection = new ImperfectionAgent();
  }

  async init(): Promise<void> {
    await this.emojiAgent.init();
  }
}
