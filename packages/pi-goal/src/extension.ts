import { createHash, randomUUID } from "node:crypto";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { requestProcessList } from "@shllcd/pi-bash/api";
import { Type } from "typebox";

import {
  BLOCKED_STATUS,
  COMPLETE_STATUS,
  CONTINUE_PROMPT,
  FAILED_STATUS,
  GOAL_SUGGESTIONS,
  completeGoal,
  createGoal,
  goalAnchor,
  goalStatusLabel,
  goalSummary,
  parseGoalState,
  pauseGoal,
  resumeGoal,
  type GoalState,
} from "./goal.ts";

const STATE_ENTRY = "pi-goal-state";
const ANCHOR_TYPE = "pi-goal-anchor";
const REMINDER_TYPE = "pi-goal-continue";
const STATUS_KEY = "pi-goal";
const STALL_LIMIT = 3;

interface GoalMessageDetails {
  readonly goalId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function goalMessageId(message: { role: string }): string | undefined {
  if (message.role !== "custom") return undefined;
  const custom = message as { customType?: unknown; details?: unknown };
  if (custom.customType !== ANCHOR_TYPE && custom.customType !== REMINDER_TYPE) return undefined;
  if (!isRecord(custom.details) || typeof custom.details.goalId !== "string") return undefined;
  return custom.details.goalId;
}

function isAnchorMessage(message: { role: string }): boolean {
  return message.role === "custom" && (message as { customType?: unknown }).customType === ANCHOR_TYPE;
}

function goalAnchorMessage(goal: GoalState, timestamp: number) {
  return {
    role: "custom" as const,
    customType: ANCHOR_TYPE,
    content: goalAnchor(goal),
    display: false,
    details: { goalId: goal.id } satisfies GoalMessageDetails,
    timestamp,
  };
}

function progressSignature(toolCalls: readonly string[]): string {
  if (toolCalls.length === 0) return "";
  return createHash("sha256").update(toolCalls.join("\n")).digest("hex");
}

export default function goalExtension(pi: ExtensionAPI): void {
  let goal: GoalState | null = null;
  let runToolCalls: string[] = [];
  let lastProgressSignature = "";
  let stalledTurns = 0;

  function resetProgressGuard(): void {
    runToolCalls = [];
    lastProgressSignature = "";
    stalledTurns = 0;
  }

  function updateStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(STATUS_KEY, goal === null ? undefined : goalStatusLabel(goal));
  }

  function setGoal(ctx: ExtensionContext, next: GoalState | null): void {
    goal = next;
    pi.appendEntry(STATE_ENTRY, next);
    updateStatus(ctx);
  }

  function restore(ctx: ExtensionContext): void {
    let restored: GoalState | null = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
      restored = parseGoalState(entry.data);
    }
    goal = restored;
    resetProgressGuard();
    updateStatus(ctx);
  }

  function sendAnchor(next: GoalState): void {
    pi.sendMessage(
      {
        customType: ANCHOR_TYPE,
        content: goalAnchor(next),
        display: false,
        details: { goalId: next.id } satisfies GoalMessageDetails,
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  function sendReminder(next: GoalState): void {
    pi.sendMessage(
      {
        customType: REMINDER_TYPE,
        content: CONTINUE_PROMPT,
        display: false,
        details: { goalId: next.id } satisfies GoalMessageDetails,
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  pi.registerCommand("goal", {
    description: "Set or control the active goal",
    getArgumentCompletions: (prefix) => {
      const query = prefix.trimStart().toLowerCase();
      const matches = GOAL_SUGGESTIONS.filter((item) => item.value.startsWith(query));
      return matches.length > 0 ? matches.map((item) => ({ value: item.value, label: item.label, description: item.description })) : null;
    },
    handler: async (args, ctx) => {
      const text = args.trim();
      if (text === "" || text === "status") {
        ctx.ui.notify(goal === null ? "No goal is set." : goalSummary(goal), "info");
        return;
      }
      if (text === "pause") {
        if (goal === null) {
          ctx.ui.notify("No goal is set.", "info");
          return;
        }
        if (goal.status === "complete") {
          ctx.ui.notify("Goal is complete.", "info");
          return;
        }
        setGoal(ctx, pauseGoal(goal, new Date().toISOString()));
        resetProgressGuard();
        ctx.ui.notify("Goal paused. Use /goal resume or /goal clear.", "info");
        return;
      }
      if (text === "resume") {
        if (goal === null) {
          ctx.ui.notify("No goal is set.", "info");
          return;
        }
        if (goal.status === "complete") {
          ctx.ui.notify("Goal is complete.", "info");
          return;
        }
        if (goal.status === "active") {
          ctx.ui.notify("Goal is already active.", "info");
          return;
        }
        const resumed = resumeGoal(goal, new Date().toISOString());
        setGoal(ctx, resumed);
        resetProgressGuard();
        ctx.ui.notify("Goal resumed. Use /goal pause or /goal clear.", "info");
        sendReminder(resumed);
        return;
      }
      if (text === "clear") {
        if (goal === null) {
          ctx.ui.notify("No goal is set.", "info");
          return;
        }
        setGoal(ctx, null);
        resetProgressGuard();
        ctx.ui.notify("Goal cleared.", "info");
        return;
      }
      const next = createGoal(randomUUID(), text, new Date().toISOString());
      setGoal(ctx, next);
      resetProgressGuard();
      ctx.ui.notify(`Goal set: ${text}. Use /goal pause to stop or /goal clear to remove.`, "info");
      sendAnchor(next);
    },
  });

  pi.registerTool({
    name: "update_goal",
    label: "Update Goal",
    description: "Complete the active goal with verified evidence, or report it blocked or failed so it pauses",
    promptSnippet: "Update the active goal: complete with verified evidence, or blocked/failed with a reason",
    promptGuidelines: [
      'Use update_goal with status "complete" only after verifying every requirement of the active goal against current authoritative evidence; include that evidence.',
      'Use update_goal with status "blocked" or "failed" and a concise reason when the goal cannot proceed; this pauses the goal for a user decision instead of looping.',
    ],
    parameters: Type.Object({
      status: Type.Union([Type.Literal(COMPLETE_STATUS), Type.Literal(BLOCKED_STATUS), Type.Literal(FAILED_STATUS)], {
        description: "Complete only when verified; use blocked or failed when the goal cannot proceed",
      }),
      evidence: Type.String({
        minLength: 1,
        description: "Concrete current-state evidence for complete, or a concise reason for blocked or failed",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (goal === null || goal.status !== "active") {
        return {
          content: [{ type: "text" as const, text: "No active goal to update." }],
          details: {},
          isError: true,
        };
      }
      const evidence = params.evidence.trim();
      if (evidence === "") {
        return {
          content: [{ type: "text" as const, text: "Evidence is required to update the goal." }],
          details: {},
          isError: true,
        };
      }
      if (params.status !== COMPLETE_STATUS) {
        const paused = pauseGoal(goal, new Date().toISOString(), `${params.status}: ${evidence}`);
        setGoal(ctx, paused);
        resetProgressGuard();
        const message = `Goal paused (${params.status}). Waiting for user decision: use /goal resume or /goal clear. Reason: ${evidence}`;
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        return {
          content: [{ type: "text" as const, text: message }],
          details: { goal: paused },
        };
      }
      const completed = completeGoal(goal, evidence, new Date().toISOString());
      setGoal(ctx, completed);
      resetProgressGuard();
      return {
        content: [{ type: "text" as const, text: `Goal marked complete. Evidence: ${evidence}` }],
        details: { goal: completed },
      };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    restore(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restore(ctx);
  });

  pi.on("context", (event, _ctx) => {
    let changed = false;
    const messages = event.messages.filter((message) => {
      const goalId = goalMessageId(message);
      if (goalId === undefined) return true;
      const keep = goal !== null && goal.status !== "complete" && goal.id === goalId;
      if (!keep) changed = true;
      return keep;
    });
    if (goal !== null && goal.status === "active") {
      const hasAnchor = messages.some((message) => isAnchorMessage(message) && goalMessageId(message) === goal?.id);
      if (!hasAnchor) {
        messages.push(goalAnchorMessage(goal, Date.now()) as (typeof messages)[number]);
        changed = true;
      }
    }
    return changed ? { messages } : undefined;
  });

  pi.on("agent_start", () => {
    runToolCalls = [];
  });

  pi.on("turn_end", (event) => {
    if (goal === null || goal.status !== "active") return;
    if (event.message.role !== "assistant" || !Array.isArray(event.message.content)) return;
    const completedCalls = new Set(
      event.toolResults.filter((result) => result.toolName !== "update_goal" && !result.isError).map((result) => result.toolCallId),
    );
    for (const block of event.message.content) {
      if (block.type !== "toolCall" || block.name === "update_goal" || !completedCalls.has(block.id)) continue;
      runToolCalls.push(`${block.name}:${JSON.stringify(block.arguments ?? {})}`);
    }
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (goal === null || goal.status !== "active" || event.outcome !== "completed") return undefined;
    if (ctx.signal?.aborted) return undefined;
    if (requestProcessList(pi)?.some((process) => process.status === "running")) return undefined;
    const active = goal;
    const signature = progressSignature(runToolCalls);
    stalledTurns = signature !== "" && signature !== lastProgressSignature ? 0 : stalledTurns + 1;
    lastProgressSignature = signature;
    if (stalledTurns >= STALL_LIMIT) {
      const reason = `no progress for ${STALL_LIMIT} consecutive turns`;
      const paused = pauseGoal(active, new Date().toISOString(), reason);
      goal = paused;
      resetProgressGuard();
      updateStatus(ctx);
      if (ctx.hasUI) ctx.ui.notify(`Goal paused: ${reason}. Waiting for user decision: /goal resume or /goal clear.`, "warning");
      return {
        entries: [...event.entries, { type: "custom", customType: STATE_ENTRY, data: paused }],
        continue: false,
      };
    }
    const entries = [...event.entries];
    const hasAnchor = event.context.contextMessages.some((message) => isAnchorMessage(message) && goalMessageId(message) === active.id);
    if (!hasAnchor) {
      entries.push({
        type: "custom_message",
        customType: ANCHOR_TYPE,
        content: goalAnchor(active),
        display: false,
        details: { goalId: active.id } satisfies GoalMessageDetails,
      });
    }
    entries.push({
      type: "custom_message",
      customType: REMINDER_TYPE,
      content: CONTINUE_PROMPT,
      display: false,
      details: { goalId: active.id } satisfies GoalMessageDetails,
    });
    return { entries, continue: true };
  });
}
