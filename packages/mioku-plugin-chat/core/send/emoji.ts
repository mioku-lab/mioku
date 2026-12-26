import * as fsPromises from "fs/promises";
import * as path from "path";
import {
  MessageSegmentImpl,
  type Bot,
  type MessageSegment,
  type MiokuContext,
} from "mioku";

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const STICKER_SUMMARY = "[动画表情]";

/** 在支持自定义表情的 QQ 适配器上以动画表情小图发送 */
export function stickerImageSegment(
  ctx: MiokuContext,
  bot: Bot | undefined,
  file: string,
): MessageSegment {
  if (bot?.adapter === "onebotv11") {
    return new MessageSegmentImpl("image", {
      file,
      sub_type: 1,
      summary: STICKER_SUMMARY,
    });
  }
  if (bot?.adapter === "icqq") {
    return new MessageSegmentImpl("image", {
      file,
      asface: true,
      summary: STICKER_SUMMARY,
    });
  }
  return file.startsWith("file://")
    ? ctx.segment.image(file, { local: true })
    : ctx.segment.image(file);
}

export type EmojiSendTarget =
  | { type: "group"; group_id: string }
  | { type: "private"; user_id: string };

async function fileExists(file: string): Promise<boolean> {
  try {
    await fsPromises.access(file);
    return true;
  } catch {
    return false;
  }
}

/** 发送贴纸，依次尝试文件 URI、base64 表情、base64 普通图片 */
export async function sendStickerToTarget(
  ctx: MiokuContext,
  bot: Bot | undefined,
  target: EmojiSendTarget,
  emojiPath: string | null | undefined,
): Promise<boolean> {
  if (!emojiPath) return false;
  if (!bot) {
    ctx.logger.error(`[sendEmoji] bot not available, skip sending emoji`);
    return false;
  }

  const fileUri = `file://${emojiPath}`;
  try {
    await bot.sendMessage(target, [
      stickerImageSegment(ctx, bot, fileUri),
    ]);
    return true;
  } catch {
    // 文件 URI 或平台表情字段不可用时继续回退
  }

  try {
    if (!(await fileExists(emojiPath))) {
      ctx.logger.warn(`[Emoji] File not found: ${emojiPath}`);
      return false;
    }
    const buffer = await fsPromises.readFile(emojiPath);
    const ext = path.extname(emojiPath).toLowerCase();
    const mimeType = MIME_BY_EXT[ext] ?? "image/jpeg";
    const dataUrl = `data:${mimeType};base64,${buffer.toString("base64")}`;
    try {
      await bot.sendMessage(target, [
        stickerImageSegment(ctx, bot, dataUrl),
      ]);
      ctx.logger.debug(`[Emoji] Sent sticker via base64: ${path.basename(emojiPath)}`);
      return true;
    } catch {
      await bot.sendMessage(target, [ctx.segment.image(dataUrl)]);
      ctx.logger.debug(`[Emoji] Sent image via base64: ${path.basename(emojiPath)}`);
      return true;
    }
  } catch (error) {
    ctx.logger.error(`[Emoji] Send failed: ${error}`);
    return false;
  }
}
