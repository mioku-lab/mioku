import type { MessageEvent, MessageGetResult, MiokuContext } from "mioku";
import type { ChatDatabase } from "../db";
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

export type QuoteResolution =
  | { status: "none" }
  | {
      status: "resolved";
      fromBot: boolean;
      content?: string;
      senderName?: string;
      senderId?: string;
    }
  | { status: "unavailable" };

function localQuoteResolution(
  messageId: string,
  db: ChatDatabase,
): QuoteResolution | null {
  const local = db.getMessageByMessageId(messageId);
  if (!local) return null;
  return {
    status: "resolved",
    fromBot: local.role === "assistant",
    content: local.content || undefined,
    senderName: local.userName,
    senderId: local.userId,
  };
}

/**
 * 解析被引用消息是谁说的。平台还能取到就先用平台消息，取不到再查本地记录；
 * 两边都没有才交给工作模型判断，能用消息本身确认时不再猜。
 */
export async function resolveQuote(
  e: MessageEvent,
  ctx: MiokuContext,
  selfId: string | undefined,
  db: ChatDatabase,
): Promise<QuoteResolution> {
  if (!e.quote_id) return { status: "none" };
  const messageId = String(e.quote_id).trim();
  const quoted = await getQuotedContent(e, ctx, selfId);
  if (quoted) {
    return {
      status: "resolved",
      fromBot: quoted.fromBot,
      content: quoted.content || undefined,
      senderName: quoted.senderName || undefined,
      senderId: quoted.senderId || undefined,
    };
  }
  return localQuoteResolution(messageId, db) ?? { status: "unavailable" };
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
