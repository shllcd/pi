export type GoalStatus = "active" | "paused" | "complete";

export interface GoalState {
  readonly id: string;
  readonly objective: string;
  readonly status: GoalStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly evidence?: string;
  readonly pauseReason?: string;
}

export const CONTINUE_PROMPT = "Continue the active goal.";
export const COMPLETE_STATUS = "complete";
export const BLOCKED_STATUS = "blocked";
export const FAILED_STATUS = "failed";

export const GOAL_SUGGESTIONS = [
  { value: "status", label: "status", description: "Show the active goal" },
  { value: "pause", label: "pause", description: "Pause goal continuation" },
  { value: "resume", label: "resume", description: "Resume a paused goal" },
  { value: "clear", label: "clear", description: "Clear the active goal" },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGoalStatus(value: unknown): value is GoalStatus {
  return value === "active" || value === "paused" || value === "complete";
}

export function parseGoalState(value: unknown): GoalState | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.objective !== "string" || !isGoalStatus(value.status)) return null;
  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return null;
  if (value.evidence !== undefined && typeof value.evidence !== "string") return null;
  if (value.pauseReason !== undefined && typeof value.pauseReason !== "string") return null;
  return {
    id: value.id,
    objective: value.objective,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.evidence === undefined ? {} : { evidence: value.evidence }),
    ...(value.pauseReason === undefined ? {} : { pauseReason: value.pauseReason }),
  };
}

export function createGoal(id: string, objective: string, timestamp: string): GoalState {
  return { id, objective, status: "active", createdAt: timestamp, updatedAt: timestamp };
}

export function pauseGoal(goal: GoalState, timestamp: string, pauseReason?: string): GoalState {
  if (goal.status === "paused") return goal;
  return { ...goal, status: "paused", updatedAt: timestamp, ...(pauseReason === undefined ? {} : { pauseReason }) };
}

export function resumeGoal(goal: GoalState, timestamp: string): GoalState {
  return { id: goal.id, objective: goal.objective, status: "active", createdAt: goal.createdAt, updatedAt: timestamp };
}

export function completeGoal(goal: GoalState, evidence: string, timestamp: string): GoalState {
  return {
    id: goal.id,
    objective: goal.objective,
    status: "complete",
    createdAt: goal.createdAt,
    updatedAt: timestamp,
    evidence,
  };
}

export function goalAnchor(goal: GoalState): string {
  return [
    `[PI GOAL ${goal.id}]`,
    `Objective: ${goal.objective}`,
    "Keep the full objective intact across turns. Inspect the current state before relying on earlier context.",
    'Verify every requirement against authoritative evidence before calling update_goal with status "complete".',
    'Do not mark the goal complete for partial work or unverified claims. If the goal cannot proceed, call update_goal with status "blocked" and a concise reason so it pauses for the user.',
    "The goal also pauses automatically after repeated turns without tool progress.",
    "User controls: /goal status, /goal pause, /goal resume, /goal clear.",
  ].join("\n");
}

export function goalSummary(goal: GoalState): string {
  const lines = [`Goal (${goal.status}): ${goal.objective}`];
  if (goal.evidence !== undefined) lines.push(`Evidence: ${goal.evidence}`);
  if (goal.pauseReason !== undefined) lines.push(`Reason: ${goal.pauseReason}`);
  const controls =
    goal.status === "active" ? "/goal pause | /goal clear" : goal.status === "paused" ? "/goal resume | /goal clear" : "/goal clear";
  lines.push(`Controls: ${controls}`);
  return lines.join("\n");
}

export function goalStatusLabel(goal: GoalState): string {
  return `G:${goal.status[0].toUpperCase()}`;
}
