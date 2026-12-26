import type { MessageEvent, MessageGetResult, MiokuContext } from "mioku";
import { readField } from "./record";
import { segImageHash, segText, segUrl } from "./segment";

export interface QuotedContent {
  messageId: string;
  senderName: string;
  senderId: string;
  /** 被引用的是不是某个已连接的机器人 */
  fromBot: boolean;
  content: string;
  imageUrl?: string;
  imageHash?: string;
}

function quotedSenderId(msg: MessageGetResult): string {
  return String(readField(msg.sender, "user_id") ?? "");
}

function quotedText(msg: MessageGetResult): string {
  return msg.message
    .filter((seg) => seg.type === "text")
    .map((seg) => segText(seg))
    .join("");
}

/** 引用的是当前机器人自己说的话时，返回被引用的文本 */
export async function isQuotingBot(
  e: MessageEvent,
  ctx: MiokuContext,
  selfId?: string,
): Promise<{ quoted: true; messageId: string; content: string } | null> {
  if (!e.quote_id) return null;
  try {
    const quoteMsg = await ctx.getQuoteMsg(e);
    if (!quoteMsg) return null;
    const botId = String(selfId ?? e.self_id ?? "").trim();
    if (!botId || quotedSenderId(quoteMsg) !== botId) return null;
    const content = quotedText(quoteMsg);
    return content ? { quoted: true, messageId: e.quote_id, content } : null;
  } catch (err) {
    ctx.logger.error(err);
    return null;
  }
}

/** 引用消息的内容（不论引用的是谁） */
export async function getQuotedContent(
  e: MessageEvent,
  ctx: MiokuContext,
  selfId?: string,
): Promise<QuotedContent | null> {
  if (!e.quote_id) return null;
  try {
    const quotedMsg = await ctx.getQuoteMsg(e);
    if (!quotedMsg?.message) return null;
    const senderId = quotedSenderId(quotedMsg);
    const imageSeg = quotedMsg.message.find((seg) => seg.type === "image");
    const sender = quotedMsg.sender;
    const botId = String(selfId ?? e.self_id ?? "").trim();
    return {
      messageId: String(e.quote_id),
      senderName: String(
        readField(sender, "card") || readField(sender, "nickname") || "",
      ),
      senderId,
      fromBot: botId !== "" && senderId === botId,
      content: quotedText(quotedMsg),
      imageUrl: imageSeg ? segUrl(imageSeg) : undefined,
      imageHash: imageSeg ? segImageHash(imageSeg) : undefined,
    };
  } catch {
    return null;
  }
}
