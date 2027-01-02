import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";

import { parseProcessStatus, publishProcesses, serveProcesses, type ProcessLog, type ProcessStatus, type ProcessSummary } from "./api.ts";
import { createProcessManager, formatProcessText, type ProcessOutput, type ProcessView } from "./background.ts";
import { createBashTool, gitFallbackEnv, readBashSettings, type BashEnv } from "./bash.ts";
import { createNushellOperations, createNuToolDefinition, setupNushell } from "./nu.ts";
const COMPLETION_TYPE = "process-complete";
const PROCESS_ENTRY_TYPE = "pi-bash-process";
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const COMPLETION_TAIL_BYTES = 512;
const LOGS_TAIL_BYTES = 64 * 1024;

interface ProcessCompletionDetails {
  processId: string;
  command: string;
  status: ProcessStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs?: number;
  totalBytes: number;
  keptBytes: number;
  droppedBytes: number;
  tailTruncated: boolean;
}

interface CompletionMessage {
  customType: string;
  content: string;
  display: boolean;
  details: ProcessCompletionDetails;
}

interface RestoredProcess {
  processId: string;
  command: string;
  status: ProcessStatus;
  exitCode: number | null;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

function processDetails(view: ProcessView, output: ProcessOutput): ProcessCompletionDetails {
  return {
    processId: view.processId,
    command: view.command,
    status: view.status,
    exitCode: view.exitCode,
    signal: view.signal,
    durationMs: view.durationMs,
    totalBytes: output.totalBytes,
    keptBytes: output.keptBytes,
    droppedBytes: output.droppedBytes,
    tailTruncated: output.tailTruncated,
  };
}

function completionMessage(view: ProcessView, output: ProcessOutput): CompletionMessage {
  return {
    customType: COMPLETION_TYPE,
    content: formatProcessText(view, output),
    display: false,
    details: processDetails(view, output),
  };
}

function processNumber(processId: string): number {
  const match = /^process-(\d+)$/.exec(processId);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

const HARNESS_GUIDELINES = [
  "- No one will answer questions: work until the task is fully done and verify the result.",
  "- Run tests and builds in the foreground with a larger timeout if needed. Use bash with background: true when a command may exceed the timeout or when other independent work can run while it executes; background processes it starts may be stopped when Pi exits. Servers, daemons, or workers that must survive Pi exiting must be started detached from bash (nohup CMD > LOG 2>&1 &, save the pid) and verified alive.",
  "- Use read rather than cat or sed. When calls do not depend on each other, make them together in one response.",
  "- Prefer the facts the task and its files give you over your own assumptions.",
  "- Before finishing, reread the task and check that every requirement it states (names, signatures, files, formats, outputs) is met.",
].join("\n");

export default function bashExtension(pi: ExtensionAPI): void {
  const base_env = { ...process.env };
  const settings = readBashSettings(base_env);
  let git_env: BashEnv | undefined;
  const git_env_get = () => (git_env ??= gitFallbackEnv(process.cwd(), base_env));
  const nushell = setupNushell(base_env, process.cwd());

  const manager = createProcessManager({
    outputLimitBytes: OUTPUT_LIMIT_BYTES,
    completionTailBytes: COMPLETION_TAIL_BYTES,
    onStarted: (view) => {
      appendProcessEntry({
        event: "start",
        processId: view.processId,
        command: view.command,
        startedAt: view.startedAt,
        timeoutSec: view.timeoutSec,
      });
      notifyProcessesChanged();
    },
    onFinished: (view, output, shouldNotify) => {
      appendProcessEntry({
        event: "finish",
        processId: view.processId,
        command: view.command,
        status: view.status,
        exitCode: view.exitCode,
        signal: view.signal,
        durationMs: view.durationMs,
        finishedAt: view.endedAt,
      });
      notifyProcessesChanged();
      if (shouldNotify) deliverCompletion(view, output);
    },
  });

  let activeCtx: ExtensionContext | undefined;
  let shuttingDown = false;
  let nextProcessNumber = 1;
  let restored = new Map<string, RestoredProcess>();
  const pendingCompletions: CompletionMessage[] = [];
  let hasNotifiedNushell = false;

  function appendProcessEntry(data: Record<string, unknown>): void {
    if (shuttingDown) return;
    pi.appendEntry(PROCESS_ENTRY_TYPE, data);
  }

  function processSummaries(): ProcessSummary[] {
    const live = manager.views();
    const liveIds = new Set(live.map((view) => view.processId));
    const processes: ProcessSummary[] = live.map((view) => ({
      processId: view.processId,
      command: view.command,
      status: view.status,
      startedAt: view.startedAt,
      ...(view.endedAt === undefined ? {} : { finishedAt: view.endedAt }),
      ...(view.durationMs === undefined ? {} : { durationMs: view.durationMs }),
    }));
    for (const record of restored.values()) {
      if (liveIds.has(record.processId)) continue;
      processes.push({
        processId: record.processId,
        command: record.command,
        status: record.status,
        ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
        ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      });
    }
    return processes.sort((left, right) => processNumber(left.processId) - processNumber(right.processId));
  }

  function processOutputText(processId: string, status: ProcessStatus): string {
    const output = manager.output(processId, LOGS_TAIL_BYTES);
    if (output !== undefined && output.totalBytes > 0) {
      return `${output.tailTruncated ? "(earlier output omitted)\n" : ""}${output.tail}`;
    }
    return status === "running" ? "(no output yet)" : "(no output)";
  }

  function processLog(processId: string): ProcessLog | undefined {
    const live = manager.view(processId);
    if (live) return { command: live.command, status: live.status, output: processOutputText(processId, live.status) };
    const record = restored.get(processId);
    if (!record) return undefined;
    return { command: record.command, status: record.status, output: "Output was not retained across sessions." };
  }

  function notifyProcessesChanged(): void {
    if (shuttingDown) return;
    publishProcesses(pi, processSummaries());
  }

  serveProcesses(pi, { list: processSummaries, log: processLog });

  function reconstruct(ctx: ExtensionContext): void {
    const records = new Map<string, RestoredProcess>();
    const liveIds = new Set(manager.views().map((view) => view.processId));
    let maxProcessNumber = 0;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== PROCESS_ENTRY_TYPE) {
        continue;
      }
      const data = entry.data as
        | {
            event?: string;
            processId?: string;
            command?: string;
            status?: unknown;
            exitCode?: number | null;
            startedAt?: number;
            finishedAt?: number;
            durationMs?: number;
          }
        | undefined;
      if (!data || typeof data.processId !== "string") continue;
      const idMatch = /^process-(\d+)$/.exec(data.processId);
      if (idMatch) maxProcessNumber = Math.max(maxProcessNumber, Number(idMatch[1]));
      const processId = data.processId;
      if (data.event === "start") {
        records.set(processId, {
          processId,
          command: data.command ?? "",
          status: "running",
          exitCode: null,
          ...(data.startedAt === undefined ? {} : { startedAt: data.startedAt }),
        });
        continue;
      }
      const status = parseProcessStatus(data.status);
      if (data.event === "finish" && status !== undefined) {
        const existing = records.get(processId);
        if (existing) {
          existing.status = status;
          existing.exitCode = data.exitCode ?? null;
          existing.finishedAt = data.finishedAt;
          if (data.durationMs !== undefined) existing.durationMs = data.durationMs;
        } else if (!liveIds.has(processId)) {
          records.set(processId, {
            processId,
            command: data.command ?? "",
            status,
            exitCode: data.exitCode ?? null,
            ...(data.finishedAt === undefined || data.durationMs === undefined ? {} : { startedAt: data.finishedAt - data.durationMs }),
            ...(data.finishedAt === undefined ? {} : { finishedAt: data.finishedAt }),
            ...(data.durationMs === undefined ? {} : { durationMs: data.durationMs }),
          });
        }
      }
    }
    for (const record of records.values()) {
      if (record.status === "running") record.status = "interrupted";
    }
    restored = records;
    nextProcessNumber = Math.max(nextProcessNumber, maxProcessNumber + 1);
  }

  function deliverCompletion(view: ProcessView, output: ProcessOutput): void {
    if (shuttingDown) return;
    const message = completionMessage(view, output);
    if (activeCtx && activeCtx.isIdle()) {
      pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
      return;
    }
    if (!activeCtx) return;
    pendingCompletions.push(message);
  }

  function flushPendingEntries(entries: SessionBoundaryDraft[]): { entries: SessionBoundaryDraft[]; continue: true } {
    const drained = pendingCompletions.splice(0);
    const drafts = drained.map((message) => ({
      type: "custom_message" as const,
      customType: message.customType,
      content: message.content,
      display: message.display,
      details: message.details,
    }));
    return { entries: [...entries, ...drafts], continue: true };
  }

  function startBackgroundProcess(command: string, cwd: string, timeoutSec: number | undefined, env: NodeJS.ProcessEnv): ProcessView {
    const processId = `process-${nextProcessNumber++}`;
    return manager.start({
      processId,
      command,
      cwd,
      env,
      ...(timeoutSec === undefined ? {} : { timeoutSec }),
    });
  }

  pi.registerTool(
    createBashTool({
      settings,
      baseEnv: base_env,
      gitEnv: git_env_get,
      shellCheckers: nushell.checkers,
      startBackgroundProcess,
    }),
  );

  if (nushell.path !== undefined) {
    const operations = createNushellOperations(nushell.path, nushell.checkers);
    pi.registerTool(createNuToolDefinition(process.cwd(), operations, nushell.checkers.has("nu")));
    pi.on("user_bash", () => ({ operations }));
  }

  pi.on("before_agent_start", (event) => {
    if (event.systemPrompt.includes("<harness_guidelines>")) return;
    event.systemPromptOptions.sections.harness_guidelines = HARNESS_GUIDELINES;
  });

  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx;
    shuttingDown = false;
    reconstruct(ctx);
    notifyProcessesChanged();
    if (!hasNotifiedNushell) {
      hasNotifiedNushell = true;
      ctx.ui.notify(nushell.notice(), nushell.isChecking() ? "info" : "warning");
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    activeCtx = ctx;
    reconstruct(ctx);
    notifyProcessesChanged();
  });

  pi.on("session_shutdown", async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    pendingCompletions.length = 0;
    await manager.abortAll();
    activeCtx = undefined;
  });

  pi.on("turn_end", async (event, ctx) => {
    if (pendingCompletions.length === 0) return;
    if (ctx.signal?.aborted || event.outcome !== "completed") return;
    return flushPendingEntries(event.entries);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (pendingCompletions.length === 0) return;
    if (ctx.signal?.aborted) return;
    return flushPendingEntries(event.entries);
  });

  pi.on("agent_settled", async (event, ctx) => {
    activeCtx = ctx;
    if (event.aborted) {
      pendingCompletions.length = 0;
      await manager.abortAll();
      return;
    }
    if (pendingCompletions.length > 0) {
      const drained = pendingCompletions.splice(0);
      for (const message of drained) {
        pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
      }
    }
  });
}
