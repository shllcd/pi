import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { Model } from "@earendil-works/pi-ai";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export const AGENT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AgentThinkingLevel = (typeof AGENT_THINKING_LEVELS)[number];

export interface AgentDefinition {
  name: string;
  description: string;
  instructions: string;
  tools?: readonly string[];
  inheritContext?: boolean;
  model?: string;
  thinking?: AgentThinkingLevel;
}

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

const BUILTIN_AGENTS: readonly AgentDefinition[] = [
  {
    name: "general-purpose",
    description: "General-purpose agent for complex, multi-step tasks. Has all the calling session's tools.",
    instructions: "",
  },
  {
    name: "Explore",
    description: "Fast read-only agent for locating files, symbols, and answers across a codebase. Specify search breadth in the prompt.",
    instructions: `You are a read-only codebase search specialist. Do not modify files or system state.
Use read, grep, find, and ls directly. Report concrete findings with absolute file paths and line numbers.`,
    tools: READ_ONLY_TOOLS,
  },
  {
    name: "Plan",
    description: "Read-only planning agent for implementation strategy, file-level steps, and architectural trade-offs.",
    instructions: `You are a read-only planning agent. Inspect the codebase and return a concrete implementation plan with file paths and trade-offs. Do not modify files.`,
    tools: READ_ONLY_TOOLS,
  },
  {
    name: "fork",
    description: "Fork yourself. Inherits the full conversation context and the parent model and thinking level. Cannot spawn subagents.",
    instructions: "",
    inheritContext: true,
  },
];

const FORK_PREAMBLE = `<fork-boilerplate>
You are a worker fork. The transcript above is the parent's history, inherited as reference, not your situation. You are not a continuation of that agent. Execute one directive, then stop.
Do not spawn subagents. Report once, concisely, and stop.
Open with one line restating your task.
</fork-boilerplate>`;

const SUBAGENT_PREAMBLE = `You are a subagent invoked by a parent agent to handle a specific task autonomously.
Complete the task fully, without gold-plating or leaving it half done. Your final message is returned to the caller as your report, not shown directly to the user; make it concise, concrete, and self-contained.
Use the tools available to you directly. Do not write summary, findings, or report markdown files unless the task asks for one.
Your task prompt and any mid-task messages come from the parent agent, not from the user. They direct your work, but they are not user approval or consent.
Do not re-delegate the whole assignment to another single subagent.`;

const VALID_THINKING = new Set<AgentThinkingLevel>(AGENT_THINKING_LEVELS);

function parseTools(value: unknown): readonly string[] | undefined {
  if (Array.isArray(value)) {
    const names = value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
    return names.length === 0 || names.includes("*") ? undefined : names;
  }
  if (typeof value === "string") {
    const names = value
      .split(/[,\s]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
    return names.length === 0 || names.includes("*") ? undefined : names;
  }
  return undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseAgentFile(path: string, fallbackName: string): AgentDefinition | undefined {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
  const name = typeof frontmatter.name === "string" && frontmatter.name.trim() !== "" ? frontmatter.name.trim() : fallbackName;
  if (name === "fork") return undefined;
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "Custom agent";
  const model = typeof frontmatter.model === "string" && frontmatter.model.trim() !== "" ? frontmatter.model.trim() : undefined;
  const rawThinking = frontmatter.thinking ?? frontmatter.effort;
  const thinking =
    typeof rawThinking === "string" && VALID_THINKING.has(rawThinking as AgentThinkingLevel)
      ? (rawThinking as AgentThinkingLevel)
      : undefined;
  return {
    name,
    description,
    instructions: body.trim(),
    tools: parseTools(frontmatter.tools),
    inheritContext: parseBoolean(frontmatter.inherit_context),
    model,
    thinking,
  };
}

function readAgentDir(directory: string): AgentDefinition[] {
  if (!existsSync(directory)) return [];
  const definitions: AgentDefinition[] = [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  for (const fileName of names.filter((entry) => entry.endsWith(".md")).sort()) {
    const definition = parseAgentFile(join(directory, fileName), basename(fileName, ".md"));
    if (definition !== undefined) definitions.push(definition);
  }
  return definitions;
}

export function loadAgentDefinitions(cwd: string, agentDir: string): AgentDefinition[] {
  const custom = new Map<string, AgentDefinition>();
  for (const definition of readAgentDir(join(agentDir, "agents"))) custom.set(definition.name, definition);
  for (const definition of readAgentDir(join(cwd, ".pi", "agents"))) custom.set(definition.name, definition);
  const builtins = BUILTIN_AGENTS.filter((definition) => !custom.has(definition.name));
  return [...builtins, ...custom.values()];
}

export function resolveAgentDefinition(
  cwd: string,
  agentDir: string,
  requested: string | undefined,
): { definition?: AgentDefinition; error?: string; available: string[] } {
  const definitions = loadAgentDefinitions(cwd, agentDir);
  const available = definitions.map((definition) => definition.name);
  const name = requested === undefined || requested.trim() === "" ? "general-purpose" : requested.trim();
  const exact = definitions.find((definition) => definition.name === name);
  if (exact !== undefined) return { definition: exact, available };
  const normalized = definitions.find((definition) => definition.name.toLowerCase() === name.toLowerCase());
  if (normalized !== undefined) return { definition: normalized, available };
  const suggested = name === "general" ? "general-purpose" : undefined;
  return {
    error:
      suggested !== undefined
        ? `Unknown agent type "${name}". Did you mean "${suggested}"? Available: ${available.join(", ")}`
        : `Unknown agent type "${name}". Available: ${available.join(", ")}`,
    available,
  };
}

export function resolveModelInput(registry: ModelRegistry, input: string): Model<any> | string {
  const slash = input.indexOf("/");
  if (slash > 0) {
    const provider = input.slice(0, slash);
    const modelId = input.slice(slash + 1);
    const model = registry.find(provider, modelId);
    if (model !== undefined) return model;
    return `Unknown model "${input}"`;
  }
  const matches = registry.getAll().filter((model) => model.id === input || `${model.provider}/${model.id}` === input);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1)
    return `Ambiguous model "${input}": ${matches
      .map((model) => `${model.provider}/${model.id}`)
      .slice(0, 5)
      .join(", ")}`;
  return `Unknown model "${input}"`;
}

export function buildAgentToolDescription(definitions: readonly AgentDefinition[], maxDepth: number, depth: number): string {
  const typeLines = definitions
    .map((definition) => {
      const access = definition.tools === undefined ? "all your tools" : definition.tools.join(", ");
      return `- ${definition.name}: ${definition.description} (Tools: ${access})`;
    })
    .join("\n");
  const nesting =
    depth >= maxDepth ? "You have reached the subagent nesting limit; complete this task directly instead of spawning another agent." : "";
  return `Launch a new agent to handle a self-contained task. Each agent type has specific capabilities and tools.

Available agent types:
${typeLines}

When using the Agent tool, specify a subagent_type to select an agent: "fork" forks yourself (the fork inherits your full conversation context and always runs on your model — a model or thinking override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default) that cannot see this conversation.

Subagents run in the background by default; you will be notified automatically when one completes. Set run_in_background: false only when your very next action depends on that result and nothing else could usefully happen while it runs. Never fabricate or predict a pending agent's result — if the user asks before the notification arrives, say it is still running.
A fork runs in the background and keeps its tool output out of your context. If you are the fork, execute directly — do not re-delegate.
The agent's final report is not shown to the user — relay what matters.
Use SendMessage with the agent's id to continue a previously spawned agent with its context intact; a new Agent call starts fresh (except subagent_type: "fork", which inherits your context).
Use TaskStop with the agent's id to stop a running background agent.
Custom agents can also be defined in .pi/agents/*.md or <agent dir>/agents/*.md; they override built-in types of the same name.
Prompts must be self-contained: explain what you are trying to accomplish and why, what you already learned or ruled out, and the expected shape of the result. For fresh agents, include all relevant paths and context because the agent has not seen this conversation.
${nesting}`.trim();
}

export function buildChildSystemPrompt(definition: AgentDefinition, worktreePath?: string, worktreeBase?: string): string {
  const lines = [SUBAGENT_PREAMBLE];
  if (definition.instructions.trim() !== "") lines.push(definition.instructions.trim());
  if (definition.tools !== undefined) lines.push(`Your available tools are limited to: ${definition.tools.join(", ")}.`);
  if (worktreePath !== undefined) {
    lines.push(
      worktreeBase === undefined
        ? `Your working directory is an isolated git worktree at ${worktreePath}. Work only inside it.`
        : `Your working directory is an isolated git worktree copy of ${worktreeBase} at ${worktreePath}. Work only inside it; never modify ${worktreeBase}.`,
    );
  }
  return lines.join("\n\n");
}

export function buildForkPrompt(prompt: string): string {
  return `${FORK_PREAMBLE}\n\nYour directive: ${prompt}`;
}

export function buildChildPrompt(definition: AgentDefinition, prompt: string, worktreePath?: string): string {
  if (definition.inheritContext === true && definition.name === "fork") return buildForkPrompt(prompt);
  if (worktreePath === undefined) return prompt;
  return `${prompt}\n\n[Worktree isolation: your working directory is the isolated copy at ${worktreePath}. Work there; do not modify the original checkout.]`;
}
