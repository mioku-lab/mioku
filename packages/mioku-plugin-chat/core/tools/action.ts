import type { AITool } from "mioku";
import type { ToolContext } from "../../types";
import { readField } from "../../utils/record";

/** 群聊里的真实动作；文字只负责说话，不负责描述自己做了什么 */
export function createActionTools(toolCtx: ToolContext): AITool[] {
  const groupId = toolCtx.groupId;
  if (!groupId) return [];

  return [
    {
      name: "poke_member",
      description:
        "在群里戳指定成员一下。只有确实想戳回去、提醒对方看消息或玩闹时才调用；调用成功后不要在文字里再说自己戳了谁。",
      parameters: {
        type: "object",
        properties: {
          user_id: {
            type: "string",
            description: "当前群聊里出现过的成员 user_id",
          },
        },
        required: ["user_id"],
      },
      handler: async (args: unknown) => {
        const userId = String(readField(args, "user_id") ?? "").trim();
        if (!userId) return { error: "缺少 user_id" };
        if (userId === String(toolCtx.selfId)) {
          return { error: "不能戳自己" };
        }
        if (toolCtx.knownUserIds && !toolCtx.knownUserIds.has(userId)) {
          return { error: "只能戳当前聊天记录里出现过的成员" };
        }
        const bot = toolCtx.ctx.pickBot(toolCtx.selfId) ?? toolCtx.event?.bot;
        if (!bot || typeof bot.pokeMember !== "function") {
          return { error: "当前平台或机器人不支持戳一戳" };
        }
        try {
          await bot.pokeMember(groupId, userId);
          return { success: true, user_id: userId };
        } catch (err) {
          return { error: `戳一戳失败：${err}` };
        }
      },
    },
  ];
}
