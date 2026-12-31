import type { AITool } from "mioku";
import type { MemoryEngine } from "../../memory";
import { normalizeMemoryKind } from "../../memory/kinds";
import type { MemoryItem, UserMemoryItem } from "../../memory/types";
import type { ToolContext } from "../../types";
import { eventAdapter } from "../../utils/adapter";
import { senderName } from "../../utils/sender";
import type { MemoryToolBudget } from "./memory";

const KINDS = [
  "fact",
  "event",
  "preference",
  "promise",
  "relation",
  "plan",
  "health",
  "other",
] as const;

function cleanText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function optionalImportance(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(5, Math.max(1, Math.round(parsed)));
}

function positiveId(value: unknown): number | undefined {
  const id = Number(value);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

function canManageGroup(role: string): boolean {
  return role === "master" || role === "owner" || role === "admin";
}

function formatGroupItem(item: MemoryItem): string {
  const who = item.userId
    ? item.userName || item.userId
    : item.userName || "群";
  const detail = item.detail ? `；${item.detail}` : "";
  return `#${item.id ?? "?"} [${item.kind}] ${who}：${item.content}${detail}（重要度 ${item.importance}）`;
}

function formatUserItem(item: UserMemoryItem): string {
  return `#${item.id} [${item.kind}] ${item.text}（重要度 ${item.importance}）`;
}

async function resolveAbout(
  toolCtx: ToolContext,
  memory: MemoryEngine,
  groupId: string,
  about: string,
): Promise<{ userId?: string; userName?: string } | null> {
  if (toolCtx.knownUserIds?.has(about)) {
    return { userId: about, userName: about };
  }
  const known = memory.resolveGroupMember(groupId, about);
  if (known) return known;
  const bot = toolCtx.ctx.pickBot(toolCtx.selfId);
  if (!bot) return null;
  try {
    const members = await bot.getGroupMembers(groupId);
    const match = members.find(
      (member) =>
        member.user_id === about ||
        member.nickname === about ||
        member.card === about,
    );
    if (!match) return null;
    return {
      userId: match.user_id,
      userName: match.card || match.nickname || about,
    };
  } catch (error) {
    toolCtx.ctx.logger.debug(`[memory] 群员解析失败：${error}`);
    return null;
  }
}

export function createMemoryWriteTool(
  toolCtx: ToolContext,
  memory: MemoryEngine,
  budget: MemoryToolBudget,
): AITool {
  return {
    name: "memory",
    description:
      "维护长期记忆。action=add 记一条；update 按 id 修改；forget 按 id 删除；list 列出；search 检索。scope=group 是本群记忆（about 填群员名字/id，或填 group 表示群级）；scope=user 是当前用户跨群、跨私聊的长期记忆，和 agent 插件共用。只记长期有用的事实：偏好、身份、约定、重要事件、关系。不要记一次性的寒暄和玩笑。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "update", "forget", "list", "search"],
          description: "要做的操作",
        },
        scope: {
          type: "string",
          enum: ["group", "user"],
          description:
            "group=本群记忆（仅群聊）；user=当前用户的跨群/私聊记忆。群聊默认 group，私聊默认 user",
        },
        content: {
          type: "string",
          description:
            "add 时的记忆正文；update 时可选。一句完整、具体、能独立看懂的话",
        },
        id: {
          type: "number",
          description: "update/forget 时的记忆 id",
        },
        about: {
          type: "string",
          description:
            "scope=group 时可选：这条记忆关于谁（群员名字或 user_id）；填 group 表示群级。不填就是当前说话人",
        },
        kind: {
          type: "string",
          enum: [...KINDS],
          description: "记忆类别",
        },
        importance: {
          type: "number",
          description: "1~5，5 表示非常重要",
        },
        detail: {
          type: "string",
          description: "scope=group 时可选的补充上下文",
        },
        query: {
          type: "string",
          description: "search 时的检索内容",
        },
        days: {
          type: "number",
          description: "scope=group 的 search 往回查多少天，默认 30",
        },
        limit: {
          type: "number",
          description: "list/search 最多返回多少条，默认 10",
        },
      },
      required: ["action"],
    },
    handler: async (args: Record<string, unknown>) => {
      if (!budget.tryUse()) {
        return {
          success: false,
          error: `记忆工具调用次数已用完（本轮上限 ${budget.max} 次），请直接用已有信息回答。`,
        };
      }

      const actionRaw = String(args.action ?? "").trim().toLowerCase();
      const action =
        actionRaw === "remember"
          ? "add"
          : actionRaw === "delete"
            ? "forget"
            : actionRaw;
      const groupId = toolCtx.groupId;
      const scopeRaw = String(args.scope ?? "").trim().toLowerCase();
      const scope: "group" | "user" =
        scopeRaw === "group"
          ? "group"
          : scopeRaw === "user"
            ? "user"
            : groupId
              ? "group"
              : "user";
      const limit = Math.max(
        1,
        Math.min(Number(args.limit) || 10, 50),
      );
      const userId = toolCtx.userId;
      const adapter = eventAdapter(
        toolCtx.ctx,
        toolCtx.event,
        toolCtx.selfId,
      );
      const userName = senderName(toolCtx.event, userId);

      try {
        if (scope === "user") {
          if (!toolCtx.config.memory.userMemoryEnabled) {
            return {
              success: false,
              error: "用户长期记忆已在配置中关闭",
            };
          }
          if (!userId) {
            return { success: false, error: "拿不到当前用户身份" };
          }
          if (action === "add") {
            const text = cleanText(args.content ?? args.text, 600);
            if (!text) return { success: false, error: "content 不能为空" };
            const result = await memory.rememberUserMemory({
              adapter,
              userId,
              userName,
              text,
              ...(args.kind !== undefined
                ? { kind: normalizeMemoryKind(args.kind) }
                : {}),
              ...(optionalImportance(args.importance) !== undefined
                ? { importance: optionalImportance(args.importance) }
                : {}),
              sourceSessionId: toolCtx.sessionId,
            });
            return {
              success: true,
              result: result.merged
                ? `和已有记忆很接近，已合并进 #${result.id}`
                : `已记住 #${result.id}`,
            };
          }
          if (action === "update") {
            const id = positiveId(args.id);
            if (!id) return { success: false, error: "update 需要 id" };
            const text =
              args.content !== undefined || args.text !== undefined
                ? cleanText(args.content ?? args.text, 600)
                : undefined;
            if (text !== undefined && !text) {
              return { success: false, error: "content 不能为空" };
            }
            const kind =
              args.kind !== undefined
                ? normalizeMemoryKind(args.kind)
                : undefined;
            const importance = optionalImportance(args.importance);
            if (
              text === undefined &&
              kind === undefined &&
              importance === undefined
            ) {
              return {
                success: false,
                error: "update 需要 content / kind / importance 至少一项",
              };
            }
            const ok = await memory.updateUserMemory({
              adapter,
              userId,
              id,
              ...(text !== undefined ? { text } : {}),
              ...(kind !== undefined ? { kind } : {}),
              ...(importance !== undefined ? { importance } : {}),
            });
            return ok
              ? { success: true, result: `已更新记忆 #${id}` }
              : { success: false, error: `没有找到记忆 #${id}` };
          }
          if (action === "forget") {
            const id = positiveId(args.id);
            if (!id) return { success: false, error: "forget 需要 id" };
            const ok = await memory.forgetUserMemory({
              adapter,
              userId,
              id,
            });
            return ok
              ? { success: true, result: `已删除记忆 #${id}` }
              : { success: false, error: `没有找到记忆 #${id}` };
          }
          if (action === "list") {
            const items = memory.listUserMemories({
              adapter,
              userId,
              limit,
            });
            return {
              success: true,
              result:
                items.length > 0
                  ? items.map(formatUserItem).join("\n")
                  : "还没有用户长期记忆。",
            };
          }
          if (action === "search") {
            const query = cleanText(args.query ?? args.content, 200);
            if (!query) return { success: false, error: "query 不能为空" };
            const items = await memory.recallUserMemory({
              adapter,
              userId,
              query,
              limit,
            });
            return {
              success: true,
              result:
                items.length > 0
                  ? items.map(formatUserItem).join("\n")
                  : "没查到相关记忆。",
            };
          }
          return { success: false, error: `未知 action：${action}` };
        }

        if (!groupId) {
          return { success: false, error: "私聊里只能管理用户记忆" };
        }
        if (
          (action === "update" || action === "forget") &&
          !canManageGroup(toolCtx.triggerSkillRole)
        ) {
          return {
            success: false,
            error: "修改或删除群记忆需要管理员权限",
          };
        }

        const aboutRaw = cleanText(args.about, 80);
        if (action === "add") {
          const content = cleanText(args.content ?? args.text, 600);
          if (!content) return { success: false, error: "content 不能为空" };
          let target: { userId?: string; userName?: string } | undefined;
          if (aboutRaw && aboutRaw.toLowerCase() !== "group") {
            target =
              (await resolveAbout(toolCtx, memory, groupId, aboutRaw)) ?? {
                userName: aboutRaw,
              };
          } else if (!aboutRaw) {
            target = { userId, userName };
          }
          const result = await memory.rememberGroupMemory({
            groupId,
            ...(target?.userId ? { userId: target.userId } : {}),
            ...(target?.userName ? { userName: target.userName } : {}),
            content,
            ...(args.kind !== undefined
              ? { kind: normalizeMemoryKind(args.kind) }
              : {}),
            ...(args.detail !== undefined
              ? { detail: cleanText(args.detail, 240) }
              : {}),
            ...(optionalImportance(args.importance) !== undefined
              ? { importance: optionalImportance(args.importance) }
              : {}),
          });
          return {
            success: true,
            result: result.merged
              ? `和已有记忆很接近，已合并进 #${result.id}`
              : `已记住 #${result.id}`,
          };
        }
        if (action === "update") {
          const id = positiveId(args.id);
          if (!id) return { success: false, error: "update 需要 id" };
          const content =
            args.content !== undefined || args.text !== undefined
              ? cleanText(args.content ?? args.text, 600)
              : undefined;
          if (content !== undefined && !content) {
            return { success: false, error: "content 不能为空" };
          }
          const detail =
            args.detail !== undefined ? cleanText(args.detail, 240) : undefined;
          const kind =
            args.kind !== undefined ? normalizeMemoryKind(args.kind) : undefined;
          const importance = optionalImportance(args.importance);
          if (
            content === undefined &&
            detail === undefined &&
            kind === undefined &&
            importance === undefined
          ) {
            return {
              success: false,
              error:
                "update 需要 content / detail / kind / importance 至少一项",
            };
          }
          const ok = await memory.updateGroupMemory({
            groupId,
            id,
            ...(content !== undefined ? { content } : {}),
            ...(detail !== undefined ? { detail } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(importance !== undefined ? { importance } : {}),
          });
          return ok
            ? { success: true, result: `已更新记忆 #${id}` }
            : { success: false, error: `没有找到记忆 #${id}` };
        }
        if (action === "forget") {
          const id = positiveId(args.id);
          if (!id) return { success: false, error: "forget 需要 id" };
          const ok = await memory.forgetItem(groupId, id);
          return ok
            ? { success: true, result: `已删除记忆 #${id}` }
            : { success: false, error: `没有找到记忆 #${id}` };
        }
        if (action === "list") {
          const items = memory.listGroupMemories({ groupId, limit: 200 });
          let filtered = items;
          if (aboutRaw.toLowerCase() === "group") {
            filtered = items.filter((item) => !item.userId);
          } else if (aboutRaw) {
            const target = await resolveAbout(
              toolCtx,
              memory,
              groupId,
              aboutRaw,
            );
            filtered = items.filter((item) =>
              target?.userId
                ? item.userId === target.userId
                : item.userName === aboutRaw,
            );
          }
          const sliced = filtered.slice(0, limit);
          return {
            success: true,
            result:
              sliced.length > 0
                ? sliced.map(formatGroupItem).join("\n")
                : "还没有符合条件的群记忆。",
          };
        }
        if (action === "search") {
          const query = cleanText(args.query ?? args.content, 200);
          if (!query) return { success: false, error: "query 不能为空" };
          const days = Number(args.days);
          const result = await memory.recallGroupContext({
            groupId,
            sessionId: toolCtx.sessionId,
            query,
            onlyMemories: true,
            literalFirst: true,
            ...(aboutRaw && aboutRaw.toLowerCase() !== "group"
              ? { who: aboutRaw }
              : {}),
            ...(Number.isFinite(days) && days > 0 ? { days } : {}),
          });
          return {
            success: true,
            result: result || "没查到相关记忆。",
          };
        }
        return { success: false, error: `未知 action：${action}` };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  };
}
