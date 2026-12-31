import type { MiokuContext } from "mioku";
import type { ChatTurnEvent } from "../types";

/** 与 agent 的身份隔离键保持同一套适配器判定 */
export function eventAdapter(
  ctx: MiokuContext,
  event: ChatTurnEvent | undefined,
  selfId: string,
): string | undefined {
  const adapter = String(
    event?.bot?.adapter ??
      event?.identity?.adapter ??
      ctx.pickBot(selfId)?.adapter ??
      "",
  ).trim();
  return adapter || undefined;
}
