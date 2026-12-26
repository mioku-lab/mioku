import { createGroupRef, type MiokuContext } from "mioku";
import type { BotRole } from "../types";
import { TtlCache } from "./ttl-cache";

export interface GroupInfoResult {
  groupName: string | undefined;
  memberCount: number | undefined;
}

const INFO_CACHE_TTL_MS = 5 * 60_000;
const INFO_CACHE_MAX = 512;

const botRoleCache = new TtlCache<BotRole>(INFO_CACHE_TTL_MS, INFO_CACHE_MAX);
const groupInfoCache = new TtlCache<GroupInfoResult>(
  INFO_CACHE_TTL_MS,
  INFO_CACHE_MAX,
);

export function clearGroupInfoCaches(): void {
  botRoleCache.clear();
  groupInfoCache.clear();
}

export function toBotRole(role: unknown): BotRole {
  return role === "owner" || role === "admin" ? role : "member";
}

function cacheKey(selfId: string, groupId: string): string {
  return `${selfId}:${groupId}`;
}

/** 机器人在群里的身份，查不到按普通成员 */
export async function getBotRole(
  ctx: MiokuContext,
  groupId: string,
  selfId: string,
): Promise<BotRole> {
  const key = cacheKey(selfId, groupId);
  const cached = botRoleCache.get(key);
  if (cached) return cached;
  try {
    const bot = ctx.pickBot(selfId);
    if (!bot) return "member";
    const memberInfo = await bot.getMemberInfo(groupId, selfId);
    const role = toBotRole(memberInfo?.role);
    botRoleCache.set(key, role);
    return role;
  } catch {
    return "member";
  }
}

export async function getGroupInfoData(
  ctx: MiokuContext,
  groupId: string,
  selfId: string,
  fallbackGroupName?: string,
): Promise<GroupInfoResult> {
  const key = cacheKey(selfId, groupId);
  const cached = groupInfoCache.get(key);
  if (cached) return cached;
  try {
    const bot = ctx.pickBot(selfId);
    if (!bot) return { groupName: fallbackGroupName, memberCount: undefined };
    const groupInfo = await createGroupRef(bot, String(groupId)).getInfo();
    if (!groupInfo) return { groupName: undefined, memberCount: undefined };
    const result: GroupInfoResult = {
      groupName: groupInfo.group_name || fallbackGroupName,
      memberCount: groupInfo.member_count,
    };
    groupInfoCache.set(key, result);
    return result;
  } catch {
    return { groupName: fallbackGroupName, memberCount: undefined };
  }
}
