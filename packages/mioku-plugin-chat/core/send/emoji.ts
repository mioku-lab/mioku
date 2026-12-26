import * as fsPromises from "fs/promises";
import * as path from "path";
import type { Bot, MiokuContext } from "mioku";

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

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

/** 发送贴纸，file:// 失败时改用 base64 */
export async function sendEmojiToTarget(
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

  try {
    await bot.sendMessage(target, [ctx.segment.image(`file://${emojiPath}`)]);
    return true;
  } catch {
    try {
      if (!(await fileExists(emojiPath))) {
        ctx.logger.warn(`[Emoji] File not found: ${emojiPath}`);
        return false;
      }
      const buffer = await fsPromises.readFile(emojiPath);
      const ext = path.extname(emojiPath).toLowerCase();
      const mimeType = MIME_BY_EXT[ext] ?? "image/jpeg";
      const dataUrl = `data:${mimeType};base64,${buffer.toString("base64")}`;
      await bot.sendMessage(target, [ctx.segment.image(dataUrl)]);
      ctx.logger.debug(`[Emoji] Sent via base64: ${path.basename(emojiPath)}`);
      return true;
    } catch (base64Err) {
      ctx.logger.error(`[Emoji] Base64 also failed: ${base64Err}`);
      return false;
    }
  }
}

/** 往群里发贴纸 */
export async function sendGroupEmoji(
  ctx: MiokuContext,
  bot: Bot | undefined,
  groupId: string,
  emojiPath: string | null | undefined,
): Promise<boolean> {
  return sendEmojiToTarget(
    ctx,
    bot,
    { type: "group", group_id: groupId },
    emojiPath,
  );
}
