import type { ChatPluginContext } from "../../context";
import type { ChatConfig, ChatTarget } from "../../types";
import { mainModelSupportsVision } from "../../utils/model";

/** 图片转成主模型可读的标记，必要时交给视觉模型描述 */
export async function imageTagsForMain(
  pluginCtx: ChatPluginContext,
  cfg: ChatConfig,
  target: ChatTarget,
  imageUrls: readonly string[],
  label: string,
): Promise<string[]> {
  if (imageUrls.length === 0) return [];
  if (mainModelSupportsVision(pluginCtx.aiService, cfg.model)) {
    return imageUrls.map(() => "[image]");
  }
  if (!cfg.isMultimodal) return imageUrls.map(() => "[image]");

  const visionAI =
    pluginCtx.visionAIInstance ?? pluginCtx.aiService.getDefault();
  if (!visionAI) return imageUrls.map(() => "[image]");

  const { processImage } = await import("../media/image-analyzer");
  return Promise.all(
    imageUrls.map(async (imageUrl) => {
      try {
        const record = await processImage(
          visionAI,
          imageUrl,
          cfg.multimodalWorkingModel,
          pluginCtx.db,
          {
            runAIRequest: (request) =>
              pluginCtx.runWithRateLimitGuard(request, {
                userId: target.userId,
                groupId: target.groupId,
                label,
                skipRetryOnRateLimit: true,
              }),
          },
        );
        const description = record?.description?.trim();
        return description ? `[image:${description}]` : "[image]";
      } catch (err) {
        pluginCtx.ctx.logger.error(
          `[chat-turn] Failed to describe image: ${err}`,
        );
        return "[image]";
      }
    }),
  );
}
