import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Model, Usage } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  getAgentDir,
  SessionManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  JOBS_REQUEST_EVENT,
  JOBS_SNAPSHOT_EVENT,
  type JobListStatus,
  type JobLog,
  type JobsRequest,
  type JobSummary,
} from "@shllcd/pi-jobs/src/api.ts";
import { Type } from "typebox";

import {
  AGENT_THINKING_LEVELS,
  buildAgentToolDescription,
  loadAgentDefinitions,
  resolveAgentDefinition,
  resolveModelInput,
  type AgentDefinition,
  type AgentThinkingLevel,
} from "./agents.ts";
import {
  AgentNavigator,
  type AgentConversation,
  type AgentStatus,
  type ConversationMessage,
  type NavigableAgent,
  type NavigableJob,
} from "./navigation.ts";
import { emptyUsage, runChild, type RunOutcome } from "./run.ts";
import type { WorktreeInfo } from "./worktree.ts";

const AGENT_ENTRY_TYPE = "pi-agents";
const NOTIFICATION_TYPE = "agent-notification";
const MAX_DEPTH = 2;
const MAX_CONCURRENT = 4;
const SELF_PATH = fileURLToPath(import.meta.url);

interface AgentRecord {
  id: string;
  type: string;
  description: string;
  status: AgentStatus;
  background: boolean;
  depth: number;
  toolCallId?: string;
  sessionFile?: string;
  result?: string;
  error?: string;
  usage: Usage;
  turns: number;
  toolUses: number;
  startedAt: number;
  completedAt?: number;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBase?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: AgentThinkingLevel;
  abortController?: AbortController;
  session?: AgentSession;
  cancelQueued?: () => void;
  completed?: boolean;
  parentAgentId?: string;
}

interface ToolDetails {
  agentId?: string;
  type?: string;
  status?: string;
  sessionFile?: string;
  result?: string;
  error?: string;
  turns?: number;
  toolUses?: number;
  usage?: Usage;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeRemoved?: boolean;
  worktreeDirty?: boolean;
  resumed?: boolean;
}

interface AgentRuntime {
  manager: AgentManager;
  depth: number;
  parentAgentId?: string;
  forked: boolean;
}

interface LaunchOptions {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  definition: AgentDefinition;
  prompt: string;
  record: AgentRecord;
  thinkingLevel?: AgentThinkingLevel;
  isolation?: "worktree";
  resumeSessionFile?: string;
  worktree?: WorktreeInfo;
  model?: Model<any>;
}

interface QueuedNotification {
  customType: string;
  content: string;
  display: boolean;
  details: Record<string, unknown>;
}

function newId(): string {
  return `agent-${randomBytes(6).toString("hex")}`;
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function statusWord(status: AgentStatus): string {
  if (status === "completed") return "finished";
  if (status === "failed") return "failed";
  if (status === "stopped") return "was stopped";
  if (status === "queued") return "is queued";
  return "is running";
}

function durationMs(record: AgentRecord): number {
  return (record.completedAt ?? Date.now()) - record.startedAt;
}

function worktreeNote(outcome: RunOutcome): string {
  if (outcome.worktree === undefined) return "";
  if (outcome.worktreeDirty === true) {
    return `\n\nWorktree kept at ${outcome.worktree.path} on branch ${outcome.worktree.branch} because it has uncommitted changes.`;
  }
  if (outcome.worktreeRemoved === true) {
    return `\n\nWorktree ${outcome.worktree.path} (branch ${outcome.worktree.branch}) was unchanged and has been removed.`;
  }
  return `\n\nWorktree at ${outcome.worktree.path} on branch ${outcome.worktree.branch}.`;
}

function formatResultText(record: AgentRecord, outcome: RunOutcome, includeUsage: boolean): string {
  const report = outcome.result.trim();
  if (outcome.status === "failed") {
    const detail = report !== "" ? `\n\nPartial output:\n${report}` : "";
    return `Agent "${record.description}" failed: ${outcome.error ?? "unknown error"}${detail}`;
  }
  if (outcome.status === "stopped") {
    const detail = report !== "" ? `\n\nPartial output:\n${report}` : "";
    return `Agent "${record.description}" was stopped: ${outcome.error ?? "stopped"}${detail}`;
  }
  const body = report !== "" ? report : "(Agent completed but returned no output.)";
  const usage = includeUsage
    ? `\n\n<usage>\nsubagent_tokens: ${outcome.usage.totalTokens}\ntool_uses: ${outcome.toolUses}\nduration_ms: ${durationMs(record)}\n</usage>`
    : "";
  return body + usage + worktreeNote(outcome);
}

function notificationText(record: AgentRecord, outcome: RunOutcome): string {
  const result =
    outcome.status === "completed"
      ? outcome.result.trim() || "(Agent completed but returned no output.)"
      : [outcome.error, outcome.result.trim()].filter((part) => part !== undefined && part !== "").join("\n\n");
  return [
    "<task-notification>",
    `<task-id>${escapeXml(record.id)}</task-id>`,
    record.toolCallId !== undefined ? `<tool-use-id>${escapeXml(record.toolCallId)}</tool-use-id>` : undefined,
    record.sessionFile !== undefined ? `<session-file>${escapeXml(record.sessionFile)}</session-file>` : undefined,
    `<status>${outcome.status}</status>`,
    `<summary>Agent "${escapeXml(record.description)}" ${statusWord(outcome.status)}</summary>`,
    `<result>${escapeXml(result)}</result>`,
    `<usage><subagent_tokens>${outcome.usage.totalTokens}</subagent_tokens><tool_uses>${outcome.toolUses}</tool_uses><duration_ms>${durationMs(record)}</duration_ms></usage>`,
    outcome.worktree !== undefined ? `<worktree>${escapeXml(worktreeNote(outcome).trim())}</worktree>` : undefined,
    "</task-notification>",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function launchAck(record: AgentRecord): string {
  return `Async agent launched successfully.
agentId: ${record.id} (internal ID - do not mention to user. Use SendMessage with to: '${record.id}', summary: '<5-10 word recap>' to continue this agent.)
The agent is working in the background. You will be notified automatically when it completes. You know nothing about its results until that notification arrives — do not report, assume, or predict them; continue other work or respond to the user in the meantime.
In your own words, briefly tell the user what you launched — do not echo this tool result.
Do not duplicate this agent's work — avoid working with the same files or topics it is using.`;
}

function stoppedOutcome(record: AgentRecord): RunOutcome {
  return {
    status: "stopped",
    result: record.result ?? "",
    error: "Agent was stopped before it finished.",
    usage: record.usage,
    turns: record.turns,
    toolUses: record.toolUses,
    ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
  };
}

function failedOutcome(record: AgentRecord, error: unknown): RunOutcome {
  return {
    status: "failed",
    result: record.result ?? "",
    error: error instanceof Error ? error.message : String(error),
    usage: record.usage,
    turns: record.turns,
    toolUses: record.toolUses,
    ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
  };
}

function builtinToolDefinition(name: string, cwd: string): ToolDefinition<any, any, any> | undefined {
  switch (name) {
    case "read":
      return createReadToolDefinition(cwd);
    case "bash":
      return createBashToolDefinition(cwd);
    case "edit":
      return createEditToolDefinition(cwd);
    case "write":
      return createWriteToolDefinition(cwd);
    case "grep":
      return createGrepToolDefinition(cwd);
    case "find":
      return createFindToolDefinition(cwd);
    case "ls":
      return createLsToolDefinition(cwd);
    case "powershell":
      return createPowerShellToolDefinition(cwd);
    default:
      return undefined;
  }
}

function readJobSummary(value: unknown): JobSummary | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as {
    jobId?: unknown;
    command?: unknown;
    status?: unknown;
    startedAt?: unknown;
    finishedAt?: unknown;
    durationMs?: unknown;
  };
  if (typeof entry.jobId !== "string" || typeof entry.command !== "string" || typeof entry.status !== "string") return undefined;
  return {
    jobId: entry.jobId,
    command: entry.command,
    status: entry.status as JobListStatus,
    ...(typeof entry.startedAt === "number" ? { startedAt: entry.startedAt } : {}),
    ...(typeof entry.finishedAt === "number" ? { finishedAt: entry.finishedAt } : {}),
    ...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {}),
  };
}

function readJobSummaries(value: unknown): readonly JobSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const jobs: JobSummary[] = [];
  for (const item of value) {
    const job = readJobSummary(item);
    if (job !== undefined) jobs.push(job);
  }
  return jobs;
}

function readJobsSnapshot(value: unknown): readonly JobSummary[] | undefined {
  if (typeof value !== "object" || value === null || !("jobs" in value)) return undefined;
  return readJobSummaries(value.jobs);
}

function parseJobLog(value: unknown): JobLog | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as { command?: unknown; status?: unknown; output?: unknown };
  if (typeof entry.command !== "string" || typeof entry.status !== "string" || typeof entry.output !== "string") return undefined;
  return { command: entry.command, status: entry.status as JobListStatus, output: entry.output };
}

function jobConversationMessage(log: JobLog): ConversationMessage {
  return { role: "bashExecution", command: log.command, output: log.output };
}

function openPersistedConversation(sessionFile: string): AgentConversation | undefined {
  try {
    const manager = SessionManager.open(sessionFile);
    const messages = manager
      .getBranch()
      .flatMap((entry) => (entry.type === "message" ? [entry.message as unknown as ConversationMessage] : []));
    const cwd = manager.getCwd();
    const definitions = new Map<string, ToolRenderers | ToolDefinition<any, any, any>>();
    return {
      messages: () => messages,
      subscribe: () => () => undefined,
      cwd: () => cwd,
      resolveTool: (name) => {
        const existing = definitions.get(name);
        if (existing !== undefined) return existing;
        const definition = builtinToolDefinition(name, cwd);
        if (definition !== undefined) definitions.set(name, definition);
        return definition;
      },
    };
  } catch {
    return undefined;
  }
}

function persistedStart(record: AgentRecord): Record<string, unknown> {
  return {
    event: "start",
    id: record.id,
    type: record.type,
    description: record.description,
    background: record.background,
    depth: record.depth,
    toolCallId: record.toolCallId,
    startedAt: record.startedAt,
    provider: record.provider,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    parentAgentId: record.parentAgentId,
  };
}

function persistedFinish(record: AgentRecord): Record<string, unknown> {
  return {
    event: "finish",
    id: record.id,
    type: record.type,
    description: record.description,
    status: record.status,
    background: record.background,
    depth: record.depth,
    toolCallId: record.toolCallId,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    sessionFile: record.sessionFile,
    result: record.result,
    error: record.error,
    usage: record.usage,
    turns: record.turns,
    toolUses: record.toolUses,
    worktreePath: record.worktreePath,
    worktreeBranch: record.worktreeBranch,
    worktreeBase: record.worktreeBase,
    provider: record.provider,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    parentAgentId: record.parentAgentId,
  };
}

class AgentManager {
  private readonly rootPi: ExtensionAPI;
  private readonly records = new Map<string, AgentRecord>();
  private readonly pending: Array<{ record: AgentRecord; start: () => void; cancel: () => void }> = [];
  private readonly backgroundCompletions = new Set<Promise<void>>();
  private readonly headlessNotifications: QueuedNotification[] = [];
  private activeCount = 0;
  private shuttingDown = false;
  private drainingHeadless = false;
  onChange: (() => void) | undefined;

  constructor(rootPi: ExtensionAPI) {
    this.rootPi = rootPi;
  }

  private changed(): void {
    this.onChange?.();
  }

  reconstruct(ctx: ExtensionContext): void {
    this.records.clear();
    const merged = new Map<string, AgentRecord>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== AGENT_ENTRY_TYPE) continue;
      const data = entry.data as Record<string, unknown> | undefined;
      if (data === undefined || typeof data.id !== "string") continue;
      const existing = merged.get(data.id);
      const record: AgentRecord = existing ?? {
        id: data.id,
        type: typeof data.type === "string" ? data.type : "general-purpose",
        description: typeof data.description === "string" ? data.description : data.id,
        status: "stopped",
        background: data.background === true,
        depth: typeof data.depth === "number" ? data.depth : 1,
        toolCallId: typeof data.toolCallId === "string" ? data.toolCallId : undefined,
        usage: emptyUsage(),
        turns: 0,
        toolUses: 0,
        startedAt: typeof data.startedAt === "number" ? data.startedAt : Date.now(),
        parentAgentId: typeof data.parentAgentId === "string" ? data.parentAgentId : undefined,
      };
      if (typeof data.sessionFile === "string") record.sessionFile = data.sessionFile;
      if (typeof data.result === "string") record.result = data.result;
      if (typeof data.error === "string") record.error = data.error;
      if (typeof data.completedAt === "number") record.completedAt = data.completedAt;
      if (typeof data.turns === "number") record.turns = data.turns;
      if (typeof data.toolUses === "number") record.toolUses = data.toolUses;
      if (data.usage !== undefined) record.usage = data.usage as Usage;
      if (typeof data.worktreePath === "string") record.worktreePath = data.worktreePath;
      if (typeof data.worktreeBranch === "string") record.worktreeBranch = data.worktreeBranch;
      if (typeof data.worktreeBase === "string") record.worktreeBase = data.worktreeBase;
      if (typeof data.provider === "string") record.provider = data.provider;
      if (typeof data.modelId === "string") record.modelId = data.modelId;
      if (typeof data.thinkingLevel === "string") record.thinkingLevel = data.thinkingLevel as AgentThinkingLevel;
      if (data.event === "finish") {
        if (typeof data.status === "string") record.status = data.status as AgentStatus;
        record.error = typeof data.error === "string" ? data.error : undefined;
      }
      if (data.event === "start") {
        record.status = "stopped";
        record.error = "Agent run was interrupted by a previous session ending.";
      }
      merged.set(record.id, record);
    }
    for (const [id, record] of merged) this.records.set(id, record);
    this.changed();
  }

  listAgents(): readonly NavigableAgent[] {
    return [...this.records.values()].map((record) => ({
      id: record.id,
      type: record.type,
      description: record.description,
      status: record.status,
      depth: record.depth,
      startedAt: record.startedAt,
      usage: record.usage,
      ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.provider !== undefined ? { provider: record.provider } : {}),
      ...(record.modelId !== undefined ? { modelId: record.modelId } : {}),
      ...(record.thinkingLevel !== undefined ? { thinkingLevel: record.thinkingLevel } : {}),
      ...(record.parentAgentId !== undefined ? { parentAgentId: record.parentAgentId } : {}),
    }));
  }

  openConversation(agentId: string): AgentConversation | undefined {
    const record = this.records.get(agentId);
    if (record === undefined) return undefined;
    if (record.session !== undefined) {
      const session = record.session;
      return {
        messages: () => session.messages as unknown as readonly ConversationMessage[],
        subscribe: (listener) => session.subscribe(() => listener()),
        cwd: () => session.sessionManager.getCwd(),
        resolveTool: (name) => session.extensionRunner.resolveToolRenderers(name, () => session.getToolDefinition(name)),
      };
    }
    if (record.sessionFile === undefined || !existsSync(record.sessionFile)) return undefined;
    return openPersistedConversation(record.sessionFile);
  }

  async executeAgent(
    pi: ExtensionAPI,
    ctx: ExtensionToolContext,
    toolCallId: string,
    params: {
      description: string;
      prompt: string;
      subagent_type?: string;
      model?: string;
      thinking?: AgentThinkingLevel;
      run_in_background?: boolean;
      isolation?: "worktree";
    },
    signal: AbortSignal | undefined,
    runtime: AgentRuntime,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: ToolDetails; usage?: Usage; isError?: boolean }> {
    const childDepth = runtime.depth + 1;
    if (childDepth > MAX_DEPTH) {
      const text = `Subagent nesting limit reached (depth ${MAX_DEPTH}). Complete this task directly using your tools instead of spawning another agent.`;
      return { content: [{ type: "text", text }], details: { status: "failed", error: text }, isError: true };
    }
    if (runtime.forked && (params.subagent_type ?? "general-purpose").toLowerCase() === "fork") {
      const text = "Fork is not available inside a forked worker. Complete this task directly using your tools.";
      return { content: [{ type: "text", text }], details: { status: "failed", error: text }, isError: true };
    }
    const resolved = resolveAgentDefinition(ctx.cwd, getAgentDir(), params.subagent_type);
    if (resolved.definition === undefined) {
      const text = resolved.error ?? "Unknown agent type";
      return { content: [{ type: "text", text }], details: { status: "failed", error: text }, isError: true };
    }
    const definition = resolved.definition;
    let model = ctx.model;
    if (definition.name !== "fork") {
      const modelInput = params.model ?? definition.model;
      if (modelInput !== undefined) {
        const found = resolveModelInput(ctx.modelRegistry, modelInput);
        if (typeof found === "string") {
          return { content: [{ type: "text", text: found }], details: { status: "failed", error: found }, isError: true };
        }
        model = found;
      }
    }
    if (model === undefined) {
      return {
        content: [{ type: "text", text: "No active model is selected for the subagent." }],
        details: { status: "failed", error: "no model" },
        isError: true,
      };
    }
    const thinkingLevel = definition.name === "fork" ? ctx.thinkingLevel : (params.thinking ?? definition.thinking ?? ctx.thinkingLevel);
    const background = runtime.depth > 0 ? false : (params.run_in_background ?? true);
    const record: AgentRecord = {
      id: newId(),
      type: definition.name,
      description: params.description,
      status: "running",
      background,
      depth: childDepth,
      toolCallId,
      usage: emptyUsage(),
      turns: 0,
      toolUses: 0,
      startedAt: Date.now(),
      provider: model.provider,
      modelId: model.id,
      thinkingLevel,
      parentAgentId: runtime.parentAgentId,
    };
    this.records.set(record.id, record);
    this.rootPi.appendEntry(AGENT_ENTRY_TYPE, persistedStart(record));
    this.changed();
    const launchOptions: LaunchOptions = {
      pi,
      ctx,
      definition,
      prompt: params.prompt,
      record,
      thinkingLevel,
      isolation: params.isolation,
      model,
    };
    const completion = this.launch(launchOptions, signal);
    if (background) {
      this.trackBackground(completion.then((outcome) => this.complete(record, outcome, pi)));
      return {
        content: [{ type: "text", text: launchAck(record) }],
        details: { agentId: record.id, type: record.type, status: record.status, sessionFile: record.sessionFile },
      };
    }
    const outcome = await completion;
    this.complete(record, outcome, pi);
    return {
      content: [{ type: "text", text: formatResultText(record, outcome, true) }],
      details: {
        agentId: record.id,
        type: record.type,
        status: outcome.status,
        sessionFile: outcome.sessionFile,
        result: outcome.result,
        error: outcome.error,
        turns: outcome.turns,
        toolUses: outcome.toolUses,
        usage: outcome.usage,
        worktreePath: outcome.worktree?.path,
        worktreeBranch: outcome.worktree?.branch,
        worktreeRemoved: outcome.worktreeRemoved,
        worktreeDirty: outcome.worktreeDirty,
      },
      usage: outcome.usage,
      isError: outcome.status !== "completed",
    };
  }

  private launch(options: LaunchOptions, parentSignal: AbortSignal | undefined): Promise<RunOutcome> {
    const record = options.record;
    const controller = new AbortController();
    record.abortController = controller;
    if (parentSignal !== undefined) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    return new Promise<RunOutcome>((resolve) => {
      const startEntry = () => {
        record.cancelQueued = undefined;
        record.status = "running";
        this.changed();
        void (async () => {
          try {
            const outcome = await this.runTask(options, controller.signal).catch((error) => failedOutcome(record, error));
            resolve(outcome);
          } finally {
            this.activeCount -= 1;
            this.pump();
          }
        })();
      };
      if (this.activeCount >= MAX_CONCURRENT) {
        record.status = "queued";
        const pendingEntry = {
          record,
          start: startEntry,
          cancel: () => resolve(stoppedOutcome(record)),
        };
        this.pending.push(pendingEntry);
        record.cancelQueued = () => {
          const index = this.pending.indexOf(pendingEntry);
          if (index < 0) return;
          this.pending.splice(index, 1);
          pendingEntry.cancel();
          this.changed();
        };
        this.changed();
        return;
      }
      this.activeCount += 1;
      startEntry();
    });
  }

  private pump(): void {
    while (this.activeCount < MAX_CONCURRENT && this.pending.length > 0) {
      const next = this.pending.shift();
      if (next === undefined) break;
      if (next.record.abortController?.signal.aborted) {
        next.cancel();
        continue;
      }
      this.activeCount += 1;
      next.start();
    }
  }

  private async runTask(options: LaunchOptions, signal: AbortSignal): Promise<RunOutcome> {
    const { pi, ctx, definition, prompt, record, model } = options;
    if (signal.aborted) return stoppedOutcome(record);
    const parentSessionFile = ctx.sessionManager.getSessionFile();
    const parentTools = pi.getActiveTools();
    return runChild({
      pi,
      ctx,
      definition,
      prompt,
      id: record.id,
      excludeToolCallId: record.toolCallId,
      parentSessionFile,
      resumeSessionFile: options.resumeSessionFile,
      parentTools,
      model,
      thinkingLevel: options.thinkingLevel,
      isolation: options.isolation,
      worktree: options.worktree,
      signal,
      selfPath: SELF_PATH,
      registerNested: (childPi, cwd) => {
        registerTools(
          childPi,
          {
            manager: this,
            depth: record.depth,
            parentAgentId: record.id,
            forked: definition.name === "fork",
          },
          cwd,
        );
      },
      onSession: (session) => {
        record.session = session;
      },
    });
  }

  private complete(record: AgentRecord, outcome: RunOutcome, pi: ExtensionAPI): void {
    if (record.completed === true) return;
    record.completed = true;
    record.status = outcome.status;
    record.result = outcome.result;
    record.error = outcome.error;
    record.usage = outcome.usage;
    record.turns = outcome.turns;
    record.toolUses = outcome.toolUses;
    record.completedAt = Date.now();
    if (outcome.sessionFile !== undefined) record.sessionFile = outcome.sessionFile;
    if (outcome.provider !== undefined) record.provider = outcome.provider;
    if (outcome.model !== undefined) record.modelId = outcome.model;
    if (outcome.worktree !== undefined) {
      record.worktreePath = outcome.worktree.path;
      record.worktreeBranch = outcome.worktree.branch;
      record.worktreeBase = outcome.worktree.base;
    }
    record.abortController = undefined;
    record.session = undefined;
    record.cancelQueued = undefined;
    this.changed();
    if (this.shuttingDown) return;
    this.rootPi.appendEntry(AGENT_ENTRY_TYPE, persistedFinish(record));
    if (record.background && outcome.provider !== undefined && outcome.model !== undefined) {
      this.rootPi.appendUsage({
        kind: "subagent",
        provider: outcome.provider,
        model: outcome.model,
        usage: outcome.usage,
        note: `${record.type}: ${record.description}`,
      });
    }
    if (record.background) {
      const notification: QueuedNotification = {
        customType: NOTIFICATION_TYPE,
        content: notificationText(record, outcome),
        display: false,
        details: {
          agentId: record.id,
          type: record.type,
          status: outcome.status,
          sessionFile: record.sessionFile,
          turns: outcome.turns,
          toolUses: outcome.toolUses,
          usage: outcome.usage,
        },
      };
      if (this.drainingHeadless) {
        this.headlessNotifications.push(notification);
      } else {
        pi.sendMessage(notification, { deliverAs: "followUp", triggerTurn: true });
      }
    }
  }

  private findRecord(to: string): AgentRecord | undefined {
    const trimmed = to.trim();
    const byId = this.records.get(trimmed);
    if (byId !== undefined) return byId;
    for (const record of this.records.values()) {
      if (record.description === trimmed) return record;
    }
    return undefined;
  }

  async sendMessage(
    pi: ExtensionAPI,
    ctx: ExtensionToolContext,
    params: { to: string; message: string; summary?: string },
    runtime: AgentRuntime,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: ToolDetails; isError?: boolean }> {
    const record = this.findRecord(params.to);
    if (record === undefined) {
      const text = `No agent found for "${params.to}".`;
      return { content: [{ type: "text", text }], details: { status: "failed", error: text }, isError: true };
    }
    if (record.status === "running" || record.status === "queued") {
      const session = record.session;
      if (record.status === "queued" || session === undefined) {
        const text = `Agent ${record.id} is still queued; wait for it to start.`;
        return { content: [{ type: "text", text }], details: { agentId: record.id, status: record.status, error: text }, isError: true };
      }
      await session.prompt(params.message, { streamingBehavior: "followUp" });
      return {
        content: [{ type: "text", text: `Message queued for running agent ${record.id}.` }],
        details: { agentId: record.id, status: record.status, resumed: true },
      };
    }
    if (record.sessionFile === undefined || !existsSync(record.sessionFile)) {
      const text = `Agent ${record.id} has no saved session to resume.`;
      return { content: [{ type: "text", text }], details: { agentId: record.id, status: record.status, error: text }, isError: true };
    }
    const definition = resolveAgentDefinition(ctx.cwd, getAgentDir(), record.type).definition;
    if (definition === undefined) {
      const text = `Agent type "${record.type}" is no longer available.`;
      return { content: [{ type: "text", text }], details: { agentId: record.id, status: record.status, error: text }, isError: true };
    }
    record.status = "running";
    record.background = true;
    record.completed = false;
    record.completedAt = undefined;
    record.result = undefined;
    record.error = undefined;
    record.startedAt = Date.now();
    record.turns = 0;
    record.toolUses = 0;
    record.usage = emptyUsage();
    record.toolCallId = undefined;
    record.parentAgentId = runtime.parentAgentId;
    this.rootPi.appendEntry(AGENT_ENTRY_TYPE, persistedStart(record));
    this.changed();
    const worktree: WorktreeInfo | undefined =
      record.worktreePath !== undefined && record.worktreeBranch !== undefined && record.worktreeBase !== undefined
        ? { path: record.worktreePath, branch: record.worktreeBranch, base: record.worktreeBase }
        : undefined;
    const storedModel =
      record.provider !== undefined && record.modelId !== undefined ? ctx.modelRegistry.find(record.provider, record.modelId) : undefined;
    const options: LaunchOptions = {
      pi,
      ctx,
      definition,
      prompt: params.message,
      record,
      thinkingLevel: record.thinkingLevel ?? ctx.thinkingLevel,
      resumeSessionFile: record.sessionFile,
      worktree,
      model: storedModel ?? ctx.model,
    };
    const completion = this.launch(options, undefined);
    this.trackBackground(completion.then((outcome) => this.complete(record, outcome, pi)));
    const text = JSON.stringify({ success: true, message: `Resuming agent ${record.id.slice(0, 8)}`, resumedAgentId: record.id });
    return {
      content: [{ type: "text", text }],
      details: { agentId: record.id, type: record.type, status: "running", sessionFile: record.sessionFile, resumed: true },
    };
  }

  async stopTask(params: {
    task_id: string;
  }): Promise<{ content: Array<{ type: "text"; text: string }>; details: ToolDetails; isError?: boolean }> {
    const record = this.findRecord(params.task_id);
    if (record === undefined) {
      const text = `No agent found for "${params.task_id}".`;
      return { content: [{ type: "text", text }], details: { status: "failed", error: text }, isError: true };
    }
    if (record.status === "queued" || record.status === "running") {
      if (record.status === "queued") record.cancelQueued?.();
      record.abortController?.abort();
      this.changed();
      return {
        content: [{ type: "text", text: `Stopped agent ${record.id}.` }],
        details: { agentId: record.id, type: record.type, status: "stopped" },
      };
    }
    return {
      content: [{ type: "text", text: `Agent ${record.id} is already ${record.status}.` }],
      details: { agentId: record.id, type: record.type, status: record.status },
    };
  }

  hasBackgroundWork(): boolean {
    return this.backgroundCompletions.size > 0;
  }

  async drainHeadless(): Promise<QueuedNotification[]> {
    this.drainingHeadless = true;
    try {
      while (this.backgroundCompletions.size > 0) {
        const completions = [...this.backgroundCompletions];
        await Promise.allSettled(completions);
      }
      return this.headlessNotifications.splice(0);
    } finally {
      this.drainingHeadless = false;
    }
  }

  private trackBackground(completion: Promise<void>): void {
    this.backgroundCompletions.add(completion);
    void completion.finally(() => this.backgroundCompletions.delete(completion));
  }

  shutdown(): void {
    this.shuttingDown = true;
    for (const entry of this.pending.splice(0)) entry.cancel();
    for (const record of this.records.values()) {
      if (record.status === "running" || record.status === "queued") record.abortController?.abort();
    }
  }
}

function registerTools(pi: ExtensionAPI, runtime: AgentRuntime, cwd: string): void {
  const { manager } = runtime;
  const definitions = loadAgentDefinitions(cwd, getAgentDir());
  const agentTool = defineTool({
    name: "Agent",
    label: "Agent",
    description: buildAgentToolDescription(definitions, MAX_DEPTH, runtime.depth),
    promptSnippet: "Delegate a self-contained task to a subagent",
    parameters: Type.Object({
      description: Type.String({ description: "A short (3-5 word) description of the task" }),
      prompt: Type.String({ description: "The task for the agent to perform" }),
      subagent_type: Type.Optional(Type.String({ description: "Agent type to use. Defaults to general-purpose." })),
      model: Type.Optional(Type.String({ description: "Optional model override (provider/modelId or model id). Ignored for fork." })),
      thinking: Type.Optional(StringEnum(AGENT_THINKING_LEVELS)),
      run_in_background: Type.Optional(
        Type.Boolean({
          description:
            "Run in the background and notify on completion (default true). Set false only when your next action depends on the result.",
        }),
      ),
      isolation: Type.Optional(StringEnum(["worktree"] as const)),
    }),
    async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
      const params = rawParams as {
        description: string;
        prompt: string;
        subagent_type?: string;
        model?: string;
        thinking?: AgentThinkingLevel;
        run_in_background?: boolean;
        isolation?: "worktree";
      };
      return manager.executeAgent(pi, ctx, toolCallId, params, signal, runtime);
    },
  });
  pi.registerTool(agentTool);
  pi.registerTool(
    defineTool({
      name: "SendMessage",
      label: "SendMessage",
      description: "Continue a previously spawned agent with its context intact, or send a follow-up while it is running.",
      parameters: Type.Object({
        to: Type.String({ description: "Agent id or description to send the message to" }),
        message: Type.String({ description: "Message to send" }),
        summary: Type.Optional(Type.String({ description: "Short recap of the message" })),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        return manager.sendMessage(pi, ctx, params, runtime);
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "TaskStop",
      label: "TaskStop",
      description: "Stop a running background agent by its id.",
      parameters: Type.Object({
        task_id: Type.String({ description: "Agent id to stop" }),
      }),
      async execute(_toolCallId, params) {
        return manager.stopTask(params);
      },
    }),
  );
}

export default function agentsExtension(pi: ExtensionAPI): void {
  const manager = new AgentManager(pi);
  let jobs: readonly JobSummary[] = [];
  const navigation = new AgentNavigator({
    listAgents: () => manager.listAgents(),
    listJobs: () =>
      jobs.map((job): NavigableJob => ({
        id: job.jobId,
        command: job.command,
        status: job.status,
        ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
        ...(job.finishedAt === undefined ? {} : { completedAt: job.finishedAt }),
        ...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }),
      })),
    openConversation: (agentId) => manager.openConversation(agentId),
    openJob: (jobId) => openJobConversation(jobId),
    hideThinkingBlock: () => pi.getSettings().hideThinkingBlock ?? false,
  });

  function loadJobLog(jobId: string): JobLog | undefined {
    let log: JobLog | undefined;
    const request: JobsRequest = {
      kind: "log",
      jobId,
      reply: (value) => {
        log = parseJobLog(value);
      },
    };
    pi.events.emit(JOBS_REQUEST_EVENT, request);
    return log;
  }

  function openJobConversation(jobId: string): AgentConversation | undefined {
    const initial = loadJobLog(jobId);
    if (initial === undefined) return undefined;
    let message = jobConversationMessage(initial);
    const listeners = new Set<() => void>();
    let unsubscribeSnapshot: (() => void) | undefined;
    const refresh = (): void => {
      const next = loadJobLog(jobId);
      if (next === undefined) return;
      const updated = jobConversationMessage(next);
      if (updated.command === message.command && updated.output === message.output) return;
      message = updated;
      for (const listener of listeners) listener();
    };
    return {
      messages: () => [message],
      subscribe: (listener) => {
        listeners.add(listener);
        if (unsubscribeSnapshot === undefined) unsubscribeSnapshot = pi.events.on(JOBS_SNAPSHOT_EVENT, refresh);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) {
            unsubscribeSnapshot?.();
            unsubscribeSnapshot = undefined;
          }
        };
      },
      cwd: () => process.cwd(),
      resolveTool: () => undefined,
    };
  }

  pi.events.on(JOBS_SNAPSHOT_EVENT, (value) => {
    const next = readJobsSnapshot(value);
    if (next === undefined) return;
    jobs = next;
    navigation.refresh();
  });

  function requestJobs(): void {
    const request: JobsRequest = {
      kind: "list",
      reply: (value) => {
        const next = readJobSummaries(value);
        if (next === undefined) return;
        jobs = next;
        navigation.refresh();
      },
    };
    pi.events.emit(JOBS_REQUEST_EVENT, request);
  }

  manager.onChange = () => navigation.refresh();
  const runtime: AgentRuntime = { manager, depth: 0, forked: false };
  pi.registerCommand("agents", {
    description: "Browse agent conversations",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Agent conversation navigation requires interactive mode.", "info");
        return;
      }
      await navigation.showAgents(ctx.ui);
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    manager.reconstruct(ctx);
    navigation.attach(ctx);
    requestJobs();
  });
  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed" || (ctx.mode !== "print" && ctx.mode !== "json") || !manager.hasBackgroundWork()) return;
    const notifications = await manager.drainHeadless();
    return {
      continue: notifications.length > 0,
      entries: notifications.map((notification) => ({ type: "custom_message" as const, ...notification })),
    };
  });
  pi.on("session_shutdown", async () => {
    navigation.detach();
    manager.shutdown();
  });
  registerTools(pi, runtime, process.cwd());
}
