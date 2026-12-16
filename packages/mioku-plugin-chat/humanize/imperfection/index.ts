import type { ChatConfig } from "../../types";
import { clampInt, clampProbability } from "./config";
import { applyTypo } from "./mutate";

export interface AppliedImperfection {
  text: string;
  /** 紧跟其后要重发的正确原句 */
  correction?: string;
}

/** 一轮对话里的不完美模拟预算 */
export interface ImperfectionPlan {
  /** 处理一条即将发出的消息 */
  apply(text: string): AppliedImperfection;
}

/** 拟人引擎的不完美模拟：发送前按概率改字，并按概率重发正确原句 */
export class ImperfectionAgent {
  createPlan(
    config: ChatConfig,
    rng: () => number = Math.random,
  ): ImperfectionPlan {
    const typo = config.typo;
    const correction = config.selfCorrection;
    const typoEnabled = Boolean(typo?.enabled);
    const typoProbability = clampProbability(typo?.probability);
    const minChars = clampInt(typo?.minChars, 1, 80, 6);
    let remaining = clampInt(typo?.maxPerTurn, 0, 3, 1);

    const correctionEnabled = Boolean(correction?.enabled);
    const correctionProbability = clampProbability(
      correction?.probability ??
        (correction as { typoCorrectionProbability?: unknown } | undefined)
          ?.typoCorrectionProbability,
    );

    return {
      apply(text) {
        if (!typoEnabled || remaining <= 0 || !text) return { text };
        if (rng() >= typoProbability) return { text };

        const result = applyTypo(text, { minChars }, rng);
        if (!result.mistake) return { text };
        remaining -= 1;

        const correctionText =
          correctionEnabled &&
          result.mistake.correction &&
          rng() < correctionProbability
            ? result.mistake.correction
            : undefined;
        return { text: result.text, correction: correctionText };
      },
    };
  }
}
