import type {
  AITool,
  MiokuContext,
  SessionToolDefinition,
  SkillPermissionRole,
} from "mioku";
import type { ChatTurnEvent, ToolContext } from "../../types";
import type { SkillToolEntry } from "../../manage/skill-session";
import {
  isExternalSkillAllowed,
  isSkillAllowedForRole,
} from "../external-skills";

const WEB_TOOL_NAMES = new Set(["web_search", "web_read_page"]);

/** 传给外部技能工具 handler 的第二个参数 */
export interface SkillRuntimeContext {
  ctx: MiokuContext;
  event: ChatTurnEvent;
  rawEvent: ChatTurnEvent;
  session_id: string;
  trigger_role: SkillPermissionRole;
  isMultimodal: boolean;
  markMediaSent: () => void;
  hasMediaSent: () => boolean;
}

/** 每轮回复内联网工具的合计调用上限，下一轮重置 */
export interface WebToolBudget {
  readonly max: number;
  tryUse(): boolean;
}

export function createWebToolBudget(max: number): WebToolBudget {
  let used = 0;
  return {
    max,
    tryUse() {
      if (max > 0 && used >= max) return false;
      used++;
      return true;
    },
  };
}

export interface SessionToolSources {
  chatTools: AITool[];
  skillTools: Map<string, SkillToolEntry>;
  extraTools?: AITool[];
}

export function buildSessionTools(
  toolCtx: ToolContext,
  sources: SessionToolSources,
  budget: WebToolBudget,
): SessionToolDefinition[] {
  const runtimeContext = createSkillRuntimeContext(toolCtx);
  const tools: SessionToolDefinition[] = [];

  const bind = (name: string, tool: AITool, limited: boolean): void => {
    tools.push({
      name,
      tool: {
        ...tool,
        handler: (args: unknown) => {
          if (limited && !budget.tryUse()) return webBudgetExceeded(budget.max);
          return tool.handler(args, runtimeContext);
        },
      },
    });
  };

  for (const tool of sources.chatTools) {
    bind(tool.name, tool, WEB_TOOL_NAMES.has(tool.name));
  }
  for (const tool of sources.extraTools ?? []) {
    bind(tool.name, tool, false);
  }

  const { config, aiService, triggerSkillRole } = toolCtx;
  for (const [name, { skillName, tool }] of sources.skillTools) {
    if (
      !config.enableExternalSkills ||
      !isExternalSkillAllowed(config, skillName) ||
      !isSkillAllowedForRole(aiService.getSkill(skillName), triggerSkillRole)
    ) {
      continue;
    }
    // 通过 load_skill 加载的内置联网功能同样计入次数
    bind(
      name,
      tool,
      WEB_TOOL_NAMES.has(skillName) && WEB_TOOL_NAMES.has(tool.name),
    );
  }

  return tools;
}

function createSkillRuntimeContext(toolCtx: ToolContext): SkillRuntimeContext {
  const event: ChatTurnEvent = toolCtx.event ?? {};
  return {
    ctx: toolCtx.ctx,
    event,
    rawEvent: event,
    session_id: toolCtx.sessionId,
    trigger_role: toolCtx.triggerSkillRole,
    isMultimodal: Boolean(toolCtx.config.isMultimodal),
    markMediaSent: () => {
      toolCtx.mediaSent = true;
    },
    hasMediaSent: () => Boolean(toolCtx.mediaSent),
  };
}

function webBudgetExceeded(max: number) {
  return {
    success: false,
    error: `Web search/read-page limit (${max}) reached for this turn. Do not call web tools again until the next turn — the limit resets then. Answer based on the information you already have.`,
  };
}
