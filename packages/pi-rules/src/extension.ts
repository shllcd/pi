import { getAgentDir, isToolCallEventType, type ExtensionAPI, type ToolCallEvent } from "@earendil-works/pi-coding-agent";

import { evaluateRules, relativeCodePath, type RuleCandidate } from "./rules.ts";
import { loadRules } from "./sources.ts";

const RULES_MESSAGE_TYPE = "pi-rules";

function rulesMessage(rules: readonly { body: string }[]): string {
  return `Follow these rules:\n${rules.map((rule) => `- ${rule.body}`).join("\n")}`;
}

function blockReason(rules: readonly { body: string }[]): string {
  return `Blocked by rule:\n${rules.map((rule) => `- ${rule.body}`).join("\n")}`;
}

function warningText(rules: readonly { body: string }[]): string {
  return `Rule warning:\n${rules.map((rule) => `- ${rule.body}`).join("\n")}`;
}

function inputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map(inputText)
      .filter((text) => text !== "")
      .join("\n");
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value)
      .map(inputText)
      .filter((text) => text !== "")
      .join("\n");
  }
  return "";
}

function candidatesForToolCall(event: ToolCallEvent, cwd: string): RuleCandidate[] {
  const candidates: RuleCandidate[] = [];
  if (isToolCallEventType("write", event)) {
    candidates.push({ kind: "code", path: relativeCodePath(cwd, event.input.path), text: event.input.content });
  }
  if (isToolCallEventType("edit", event)) {
    candidates.push({
      kind: "code",
      path: relativeCodePath(cwd, event.input.path),
      text: event.input.edits.map((edit) => edit.newText).join("\n"),
    });
  }
  const text = inputText(event.input);
  if (text !== "") candidates.push({ kind: "tool", tool: event.toolName, text });
  return candidates;
}

export default function rulesExtension(pi: ExtensionAPI): void {
  let rules: ReturnType<typeof loadRules> = [];
  const pendingWarnings = new Map<string, string>();

  pi.on("session_start", async (_event, ctx) => {
    rules = loadRules({ cwd: ctx.cwd, agentDir: getAgentDir(), projectTrusted: ctx.isProjectTrusted() });
    pendingWarnings.clear();
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (rules.length === 0) return;
    const hasRulesMessage = ctx.sessionManager
      .getBranch()
      .some((entry) => entry.type === "custom_message" && entry.customType === RULES_MESSAGE_TYPE);
    if (hasRulesMessage) return;
    return { message: { customType: RULES_MESSAGE_TYPE, content: rulesMessage(rules), display: false } };
  });

  pi.on("tool_call", async (event, ctx) => {
    const evaluations = candidatesForToolCall(event, ctx.cwd).map((candidate) => evaluateRules(rules, candidate));
    const blocked = evaluations.flatMap((evaluation) => evaluation.blocked);
    const warnings = evaluations.flatMap((evaluation) => evaluation.warnings);
    if (blocked.length > 0) {
      pendingWarnings.delete(event.toolCallId);
      return { block: true, reason: blockReason(blocked) };
    }
    if (warnings.length > 0) {
      pendingWarnings.set(event.toolCallId, warningText(warnings));
    }
  });

  pi.on("tool_result", async (event) => {
    const warning = pendingWarnings.get(event.toolCallId);
    if (warning === undefined) return;
    pendingWarnings.delete(event.toolCallId);
    return { content: [...event.content, { type: "text", text: `\n\n${warning}` }] };
  });

  pi.on("agent_end", async () => {
    pendingWarnings.clear();
  });
}
