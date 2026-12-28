import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";

import { buildChildPrompt, buildChildSystemPrompt, type AgentDefinition, type AgentThinkingLevel } from "./agents.ts";
import { cleanupWorktree, createWorktree, type WorktreeInfo } from "./worktree.ts";

export type RunStatus = "completed" | "failed" | "stopped";

export interface RunOptions {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  definition: AgentDefinition;
  prompt: string;
  id: string;
  excludeToolCallId?: string;
  parentSessionFile?: string;
  resumeSessionFile?: string;
  parentTools: readonly string[];
  model?: Model<any>;
  thinkingLevel?: AgentThinkingLevel;
  isolation?: "worktree";
  worktree?: WorktreeInfo;
  signal?: AbortSignal;
  selfPath: string;
  registerNested: (childPi: ExtensionAPI, cwd: string) => void;
  onProgress?: (text: string) => void;
  onSession?: (session: AgentSession | undefined) => void;
}

export interface RunOutcome {
  status: RunStatus;
  result: string;
  error?: string;
  usage: Usage;
  turns: number;
  toolUses: number;
  sessionFile?: string;
  provider?: string;
  model?: string;
  worktree?: WorktreeInfo;
  worktreeRemoved?: boolean;
  worktreeDirty?: boolean;
}

type UsageCarrier = { usage?: Usage };

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function addUsage(target: Usage, usage: Usage | undefined): void {
  if (usage === undefined) return;
  target.input += usage.input;
  target.output += usage.output;
  target.cacheRead += usage.cacheRead;
  target.cacheWrite += usage.cacheWrite;
  target.totalTokens += usage.totalTokens;
  target.cost.input += usage.cost.input;
  target.cost.output += usage.cost.output;
  target.cost.cacheRead += usage.cost.cacheRead;
  target.cost.cacheWrite += usage.cost.cacheWrite;
  target.cost.total += usage.cost.total;
}

function messagesUsage(messages: readonly unknown[]): Usage {
  const total = emptyUsage();
  for (const message of messages) {
    addUsage(total, (message as UsageCarrier).usage);
  }
  return total;
}

function textFromMessage(message: AssistantMessage | undefined): string {
  if (message === undefined) return "";
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

function lastAssistant(session: AgentSession): AssistantMessage | undefined {
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index];
    if (message.role === "assistant") return message as AssistantMessage;
  }
  return undefined;
}

function resolveSelfPath(path: string): string {
  return resolve(path);
}

function childSessionDir(parentSessionFile: string, parentSessionId: string): string {
  return join(dirname(parentSessionFile), parentSessionId, "subagents");
}

function seedForkHistory(sessionManager: SessionManager, ctx: ExtensionContext, excludeToolCallId?: string): void {
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role: string; content?: unknown };
    if (message.role === "system") continue;
    if (excludeToolCallId !== undefined && Array.isArray(message.content)) {
      const referencesTrigger = message.content.some((block: { type?: string; id?: string; toolCallId?: string }) => {
        if (message.role === "assistant") return block.type === "toolCall" && block.id === excludeToolCallId;
        if (message.role === "toolResult") return block.toolCallId === excludeToolCallId;
        return false;
      });
      if (referencesTrigger) continue;
    }
    sessionManager.appendMessage(entry.message as never);
  }
}

function selectedTools(definition: AgentDefinition, parentTools: readonly string[]): string[] {
  if (definition.tools !== undefined) return [...definition.tools];
  const tools = [...parentTools];
  if (definition.name === "fork") return tools.filter((name) => name !== "Agent");
  return tools;
}

function childModelRuntime(ctx: ExtensionContext): ModelRuntime | undefined {
  return (ctx.modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
}

function buildRunPrompt(definition: AgentDefinition, prompt: string, worktree?: WorktreeInfo): string {
  return buildChildPrompt(definition, prompt, worktree?.path);
}

export async function runChild(options: RunOptions): Promise<RunOutcome> {
  const {
    pi,
    ctx,
    definition,
    prompt,
    id,
    excludeToolCallId,
    parentSessionFile,
    resumeSessionFile,
    parentTools,
    signal,
    selfPath,
    registerNested,
  } = options;
  const agentDir = getAgentDir();
  let worktree = options.worktree;
  const resuming = resumeSessionFile !== undefined && existsSync(resumeSessionFile);
  const childSessionRoot =
    parentSessionFile !== undefined ? childSessionDir(parentSessionFile, ctx.sessionManager.getSessionId()) : undefined;
  const sessionManager = resuming
    ? SessionManager.open(resumeSessionFile, childSessionRoot)
    : parentSessionFile !== undefined
      ? SessionManager.create(ctx.cwd, childSessionRoot, { parentSession: parentSessionFile })
      : SessionManager.inMemory(ctx.cwd);
  if (!resuming && definition.inheritContext === true) seedForkHistory(sessionManager, ctx, excludeToolCallId);
  const cwd = worktree?.path ?? sessionManager.getCwd();
  if (worktree === undefined && !resuming && options.isolation === "worktree") {
    worktree = await createWorktree(pi, ctx.cwd, id);
  }
  const effectiveCwd = worktree?.path ?? cwd;
  const settingsManager = SettingsManager.create(effectiveCwd, agentDir, { projectTrusted: ctx.isProjectTrusted() });
  const modelRuntime = childModelRuntime(ctx);
  const self = resolveSelfPath(selfPath);
  const tools = selectedTools(definition, parentTools);
  const load = new DefaultResourceLoader({
    cwd: effectiveCwd,
    agentDir,
    settingsManager,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt: buildChildSystemPrompt(definition, worktree?.path, worktree?.base),
    extensionFactories: [
      {
        name: "pi-agents-child",
        hidden: true,
        factory: (childPi: ExtensionAPI) => registerNested(childPi, effectiveCwd),
      },
    ],
    extensionsOverride: (result) => ({
      ...result,
      extensions: result.extensions.filter((extension) => resolveSelfPath(extension.resolvedPath || extension.path) !== self),
    }),
  });
  await load.reload();
  const { session } = await createAgentSession({
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager,
    ...(modelRuntime !== undefined ? { modelRuntime } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
    tools,
    resourceLoader: load,
  });
  await session.bindExtensions({});
  options.onSession?.(session);
  let turns = 0;
  let toolUses = 0;
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort();
    void session.abort();
  };
  if (signal !== undefined) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "turn_end") turns += 1;
    if (event.type === "tool_execution_start") toolUses += 1;
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      options.onProgress?.(event.assistantMessageEvent.delta);
    }
  });
  const priorMessageCount = session.messages.length;
  let thrown: unknown;
  try {
    if (!controller.signal.aborted) {
      await session.prompt(resuming ? options.prompt : buildRunPrompt(definition, prompt, worktree));
    }
  } catch (error) {
    thrown = error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    unsubscribe();
  }
  const last = lastAssistant(session);
  const usage = messagesUsage(session.messages.slice(priorMessageCount));
  const sessionFile = session.sessionFile;
  let status: RunStatus = "completed";
  let error: string | undefined;
  if (controller.signal.aborted) {
    status = "stopped";
    error = "Agent was stopped before it finished.";
  } else if (thrown !== undefined) {
    status = "failed";
    error = thrown instanceof Error ? thrown.message : typeof thrown === "string" ? thrown : JSON.stringify(thrown);
  } else if (last?.stopReason === "error" || session.state.errorMessage !== undefined) {
    status = "failed";
    error = last?.errorMessage?.trim() || session.state.errorMessage?.trim() || "Agent failed";
  } else if (last?.stopReason === "aborted") {
    status = "stopped";
    error = last.errorMessage?.trim() || "Agent was aborted";
  } else if (last?.stopReason === "length") {
    status = "failed";
    error = "Agent stopped at the output token limit with a partial report.";
  }
  let report = textFromMessage(last);
  if (report.trim() === "" && status !== "completed") {
    for (let index = session.messages.length - 2; index >= 0; index -= 1) {
      const previous = session.messages[index];
      if (previous.role !== "assistant") continue;
      const candidate = textFromMessage(previous as AssistantMessage);
      if (candidate.trim() !== "") {
        report = candidate;
        break;
      }
    }
  }
  const provider = last?.provider;
  const model = last?.model;
  options.onSession?.(undefined);
  session.dispose();
  let worktreeRemoved: boolean | undefined;
  let worktreeDirty: boolean | undefined;
  if (worktree !== undefined && options.isolation === "worktree") {
    const cleanup = await cleanupWorktree(pi, worktree);
    worktreeRemoved = cleanup.removed;
    worktreeDirty = cleanup.dirty;
  }
  return {
    status,
    result: report,
    ...(error !== undefined ? { error } : {}),
    usage,
    turns,
    toolUses,
    ...(sessionFile !== undefined ? { sessionFile } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}),
    ...(worktreeDirty !== undefined ? { worktreeDirty } : {}),
  };
}
