import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft, Theme, ThemeBg } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { JOBS_REQUEST_EVENT, JOBS_SNAPSHOT_EVENT, type JobListStatus, type JobLog, type JobsRequest, type JobSummary } from "./api.ts";
import { createJobManager, formatJobText, type JobOutput, type JobStatus, type JobView } from "./background.ts";

const TOOL_NAME = "job";
const COMPLETION_TYPE = "job-complete";
const JOB_ENTRY_TYPE = "pi-jobs";
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const COMPLETION_TAIL_BYTES = 4 * 1024;
const LOGS_TAIL_BYTES = 64 * 1024;
const COMMAND_PREVIEW = 160;
const RESULT_PREVIEW_LINES = 10;
const CALL_ARGS_PREVIEW_CHARS = 100;
const NO_POLL =
  "Never poll a running job: after action=start, end your turn and answer only on its completion message, which carries exit status and the output tail.";

interface JobCompletionDetails {
  jobId: string;
  command: string;
  status: JobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs?: number;
  totalBytes: number;
  keptBytes: number;
  droppedBytes: number;
  tailTruncated: boolean;
}

interface JobToolDetails {
  jobId?: string;
  command?: string;
  status?: string;
  jobs?: { jobId: string; status: string; command: string }[];
  output?: JobOutput;
}

interface CompletionMessage {
  customType: string;
  content: string;
  display: boolean;
  details: JobCompletionDetails;
}

interface PendingCompletion {
  jobId: string;
  message: CompletionMessage;
}

type StoredJobStatus = JobListStatus;

interface RestoredJob {
  jobId: string;
  command: string;
  status: StoredJobStatus;
  exitCode: number | null;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

function jobDetails(view: JobView, output: JobOutput): JobCompletionDetails {
  return {
    jobId: view.jobId,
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

function completionMessage(view: JobView, output: JobOutput): CompletionMessage {
  return {
    customType: COMPLETION_TYPE,
    content: formatJobText(view, output),
    display: false,
    details: jobDetails(view, output),
  };
}

interface JobRowState {
  jobId?: string;
}

class JobRowSegment implements Component {
  constructor(
    private readonly content: () => string,
    private readonly background: () => ThemeBg,
    private readonly theme: Theme,
    private readonly outputPad: number,
    private readonly hasTopPad: boolean,
    private readonly hasBottomPad: boolean,
  ) {}

  render(width: number): readonly string[] {
    const background = this.background();
    const padX = Math.max(0, this.outputPad);
    const contentWidth = Math.max(1, width - padX * 2);
    const padded = new Text(this.content(), 0, 0).render(contentWidth);
    const lines: string[] = [];
    const emptyLine = this.theme.bg(background, " ".repeat(width));
    if (this.hasTopPad) lines.push(emptyLine);
    const leftPad = " ".repeat(padX);
    for (const line of padded) {
      const raw = leftPad + line;
      const fullLine = raw + " ".repeat(Math.max(0, width - visibleWidth(raw)));
      lines.push(this.theme.bg(background, fullLine));
    }
    if (this.hasBottomPad) lines.push(emptyLine);
    return lines;
  }

  invalidate(): void {}
}

function formatCallText(args: Record<string, unknown>, theme: Theme, expanded: boolean): string {
  const header = theme.fg("toolTitle", theme.bold(TOOL_NAME));
  const entries = Object.entries(args);
  if (entries.length === 0) return header;
  if (expanded) {
    const lines = entries.map(([key, value]) => {
      const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
      return `  ${key}: ${text.replace(/\t/g, "   ").replace(/\r/g, "").split("\n").join("\n    ")}`;
    });
    return `${header}\n${theme.fg("muted", lines.join("\n"))}`;
  }
  const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
  const preview = pairs.length > CALL_ARGS_PREVIEW_CHARS ? `${pairs.slice(0, CALL_ARGS_PREVIEW_CHARS - 3)}...` : pairs;
  return `${header} ${theme.fg("muted", preview)}`;
}

function formatResultLines(
  content: readonly { type: string; text?: string }[],
  expanded: boolean,
  theme: Theme,
  keyHint: (keybinding: "app.tools.expand", description: string) => string,
): string {
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  const lines = text.split("\n");
  const shown = expanded ? lines : lines.slice(0, RESULT_PREVIEW_LINES);
  let styled = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
  const remaining = lines.length - shown.length;
  if (remaining > 0) {
    styled += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
  }
  return styled;
}

function statusBackground(status: StoredJobStatus): ThemeBg {
  if (status === "completed") return "toolSuccessBg";
  if (status === "failed" || status === "timed_out") return "toolErrorBg";
  return "toolPendingBg";
}

function compactCommand(command: string): string {
  const singleLine = command.replace(/\s+/g, " ");
  return singleLine.length > COMMAND_PREVIEW ? `${singleLine.slice(0, COMMAND_PREVIEW - 3)}...` : singleLine;
}

function listLine(view: JobView): string {
  const duration =
    view.durationMs !== undefined
      ? `${(view.durationMs / 1000).toFixed(1)}s`
      : `${((Date.now() - view.startedAt) / 1000).toFixed(1)}s running`;
  return `${view.jobId} ${view.status} (${duration}) — ${compactCommand(view.command)}`;
}

function readJobsRequest(value: unknown): JobsRequest | undefined {
  if (typeof value !== "object" || value === null || !("kind" in value) || !("reply" in value)) return undefined;
  if (typeof value.reply !== "function") return undefined;
  if (value.kind === "list") {
    return { kind: "list", reply: value.reply as (jobs: readonly JobSummary[]) => void };
  }
  if (value.kind === "log" && "jobId" in value && typeof value.jobId === "string") {
    return { kind: "log", jobId: value.jobId, reply: value.reply as (log: JobLog | undefined) => void };
  }
  return undefined;
}

function jobNumber(jobId: string): number {
  const match = /^job-(\d+)$/.exec(jobId);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

export default function jobsExtension(pi: ExtensionAPI): void {
  const manager = createJobManager({
    env: { ...process.env },
    outputLimitBytes: OUTPUT_LIMIT_BYTES,
    completionTailBytes: COMPLETION_TAIL_BYTES,
    onStarted: (view) => {
      appendJobEntry({
        event: "start",
        jobId: view.jobId,
        command: view.command,
        startedAt: view.startedAt,
        timeoutSec: view.timeoutSec,
      });
      notifyJobsChanged();
    },
    onFinished: (view, output, shouldNotify) => {
      appendJobEntry({
        event: "finish",
        jobId: view.jobId,
        command: view.command,
        status: view.status,
        exitCode: view.exitCode,
        signal: view.signal,
        durationMs: view.durationMs,
        finishedAt: view.endedAt,
      });
      notifyJobsChanged();
      if (shouldNotify) deliverCompletion(view, output);
    },
  });

  let activeCtx: ExtensionContext | undefined;
  let shuttingDown = false;
  let disposed = false;
  let nextJobNumber = 1;
  let restored = new Map<string, RestoredJob>();
  const pendingCompletions: PendingCompletion[] = [];

  function appendJobEntry(data: Record<string, unknown>): void {
    if (disposed || shuttingDown) return;
    pi.appendEntry(JOB_ENTRY_TYPE, data);
  }

  function jobSummaries(): JobSummary[] {
    const live = manager.views();
    const liveIds = new Set(live.map((view) => view.jobId));
    const jobs: JobSummary[] = live.map((view) => ({
      jobId: view.jobId,
      command: view.command,
      status: view.status,
      startedAt: view.startedAt,
      ...(view.endedAt === undefined ? {} : { finishedAt: view.endedAt }),
      ...(view.durationMs === undefined ? {} : { durationMs: view.durationMs }),
    }));
    for (const record of restored.values()) {
      if (liveIds.has(record.jobId)) continue;
      jobs.push({
        jobId: record.jobId,
        command: record.command,
        status: record.status,
        ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
        ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      });
    }
    return jobs.sort((left, right) => jobNumber(left.jobId) - jobNumber(right.jobId));
  }

  function lookupRestored(jobId: string): RestoredJob | undefined {
    return restored.get(jobId);
  }

  function jobLog(jobId: string): JobLog | undefined {
    const live = manager.view(jobId);
    if (live) {
      const output = manager.output(jobId, LOGS_TAIL_BYTES);
      let text = "";
      if (output !== undefined && output.totalBytes > 0) {
        text = `${output.tailTruncated ? "(earlier output omitted)\n" : ""}${output.tail}`;
      } else {
        text = live.status === "running" ? "(no output yet)" : "(no output)";
      }
      return { command: live.command, status: live.status, output: text };
    }
    const record = lookupRestored(jobId);
    if (!record) return undefined;
    return { command: record.command, status: record.status, output: "Output was not retained across sessions." };
  }

  function notifyJobsChanged(): void {
    if (shuttingDown) return;
    pi.events.emit(JOBS_SNAPSHOT_EVENT, { jobs: jobSummaries() });
  }

  pi.events.on(JOBS_REQUEST_EVENT, (value) => {
    const request = readJobsRequest(value);
    if (!request) return;
    if (request.kind === "list") request.reply(jobSummaries());
    else request.reply(jobLog(request.jobId));
  });

  function reconstruct(ctx: ExtensionContext): void {
    const records = new Map<string, RestoredJob>();
    const liveIds = new Set(manager.views().map((view) => view.jobId));
    let maxJobNumber = 0;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== JOB_ENTRY_TYPE) continue;
      const data = entry.data as
        | {
            event?: string;
            jobId?: string;
            command?: string;
            status?: StoredJobStatus;
            exitCode?: number | null;
            startedAt?: number;
            finishedAt?: number;
            durationMs?: number;
          }
        | undefined;
      if (!data || typeof data.jobId !== "string") continue;
      const match = /^job-(\d+)$/.exec(data.jobId);
      if (match) maxJobNumber = Math.max(maxJobNumber, Number(match[1]));
      if (data.event === "start") {
        records.set(data.jobId, {
          jobId: data.jobId,
          command: data.command ?? "",
          status: "running",
          exitCode: null,
          ...(data.startedAt === undefined ? {} : { startedAt: data.startedAt }),
        });
        continue;
      }
      if (data.event === "finish" && data.status) {
        const existing = records.get(data.jobId);
        if (existing) {
          existing.status = data.status;
          existing.exitCode = data.exitCode ?? null;
          existing.finishedAt = data.finishedAt;
          if (data.durationMs !== undefined) existing.durationMs = data.durationMs;
        } else if (!liveIds.has(data.jobId)) {
          records.set(data.jobId, {
            jobId: data.jobId,
            command: data.command ?? "",
            status: data.status,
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
    nextJobNumber = Math.max(nextJobNumber, maxJobNumber + 1);
  }

  function deliverCompletion(view: JobView, output: JobOutput): void {
    if (disposed || shuttingDown) return;
    const message = completionMessage(view, output);
    if (activeCtx && activeCtx.isIdle()) {
      pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
      return;
    }
    if (!activeCtx) return;
    pendingCompletions.push({ jobId: view.jobId, message });
  }

  function flushPendingEntries(entries: SessionBoundaryDraft[]): { entries: SessionBoundaryDraft[]; continue: true } {
    const drained = pendingCompletions.splice(0);
    const drafts = drained.map((item) => ({
      type: "custom_message" as const,
      customType: item.message.customType,
      content: item.message.content,
      display: item.message.display,
      details: item.message.details,
    }));
    return {
      entries: [...entries, ...drafts],
      continue: true,
    };
  }

  function toolResult(text: string, details: JobToolDetails, isError = false) {
    return {
      content: [{ type: "text" as const, text }],
      details,
      ...(isError ? { isError: true } : {}),
    };
  }

  function jobStatus(jobId: string, fallback?: JobStatus | StoredJobStatus): StoredJobStatus {
    return manager.view(jobId)?.status ?? lookupRestored(jobId)?.status ?? fallback ?? "running";
  }

  function rowBackground(args: Record<string, unknown>, state: JobRowState, isPartial: boolean, isError: boolean): ThemeBg {
    if (args.action === "start") {
      if (!state.jobId) return "toolPendingBg";
      return statusBackground(jobStatus(state.jobId));
    }
    if (isPartial) return "toolPendingBg";
    if (isError) return "toolErrorBg";
    return "toolSuccessBg";
  }

  pi.registerTool({
    name: TOOL_NAME,
    label: "Background Job",
    description:
      "Start long-running or waiting work in the background and control background jobs. Jobs are session-scoped and are stopped when Pi exits. action=start runs a shell command and returns immediately with a job id; the process keeps running while you work, and one completion message with exit status and output tail wakes you when it finishes. Use this for any task that must wait or run long, including Python work (write the script to a file, then start `python3 path/to/script.py` as a job). action=list lists jobs, action=logs reads a job's bounded output tail, action=cancel stops a job.",
    promptSnippet: "Run long-running or waiting work in the background and inspect or cancel jobs",
    renderShell: "self",
    renderCall(args, theme, context) {
      const state = context.state as JobRowState;
      return new JobRowSegment(
        () => formatCallText(args, theme, context.expanded),
        () => rowBackground(args, state, context.isPartial, context.isError),
        theme,
        context.outputPad,
        true,
        context.isPartial,
      );
    },
    renderResult(result, options, theme, context) {
      const state = context.state as JobRowState;
      const details = result.details as JobToolDetails | undefined;
      if (context.args.action === "start" && details?.jobId) state.jobId = details.jobId;
      return new JobRowSegment(
        () => formatResultLines(result.content, options.expanded, theme, (id, description) => context.keyHint(id, description)),
        () => rowBackground(context.args, state, options.isPartial, context.isError),
        theme,
        context.outputPad,
        false,
        true,
      );
    },
    promptGuidelines: [
      `Use job with action=start for any work that must wait or run long (sleep or delay, polling, watch/follow, slow computation), including Python waits, instead of blocking a foreground bash or ipython call. Never call time.sleep/asyncio.sleep or run sleep inside a foreground tool. For Python, write a script file and start it with job action=start (\`python3 path/to/script.py\`). After starting a job, finish your turn or do other work; ${NO_POLL} Jobs are stopped when Pi exits; use detached bash for daemons that must survive the session.`,
    ],
    parameters: Type.Object({
      action: StringEnum(["start", "list", "logs", "cancel"] as const),
      command: Type.Optional(Type.String({ description: "Shell command to start when action=start" })),
      job_id: Type.Optional(Type.String({ description: "Job id for action=logs or action=cancel" })),
      timeout: Type.Optional(Type.Number({ description: "Optional timeout in seconds; kills the job and reports a timeout" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      activeCtx = ctx;
      if (params.action === "start") {
        if (signal?.aborted) return toolResult("Aborted before start", {}, true);
        const command = params.command ?? "";
        if (command.trim() === "") return toolResult("Missing command for action=start", {}, true);
        if (params.timeout !== undefined && (!Number.isFinite(params.timeout) || params.timeout <= 0)) {
          return toolResult("Invalid timeout: must be a positive finite number of seconds", {}, true);
        }
        const jobId = `job-${nextJobNumber++}`;
        const view = manager.start({ jobId, command, cwd: ctx.cwd, timeoutSec: params.timeout });
        const timeoutNote = view.timeoutSec !== undefined ? ` with timeout ${view.timeoutSec}s` : "";
        return toolResult(`Started ${view.jobId}${timeoutNote}: ${compactCommand(view.command)}\nRunning in the background. ${NO_POLL}`, {
          jobId: view.jobId,
          command: view.command,
          status: view.status,
        });
      }
      if (params.action === "list") {
        const live = manager.views();
        const liveIds = new Set(live.map((view) => view.jobId));
        const historical = [...restored.values()].filter((record) => !liveIds.has(record.jobId));
        if (live.length === 0 && historical.length === 0) {
          return toolResult("No background jobs.", { jobs: [] });
        }
        const lines = [
          ...live.map(listLine),
          ...historical.map((record) => `${record.jobId} ${record.status} — ${compactCommand(record.command)}`),
        ];
        return toolResult(lines.join("\n"), {
          jobs: [
            ...live.map((view) => ({ jobId: view.jobId, status: view.status, command: view.command })),
            ...historical.map((record) => ({ jobId: record.jobId, status: record.status, command: record.command })),
          ],
        });
      }
      if (params.action === "logs") {
        const jobId = params.job_id;
        if (!jobId) return toolResult("Missing job_id for action=logs", {}, true);
        const view = manager.view(jobId);
        if (!view) {
          const record = lookupRestored(jobId);
          if (record) {
            return toolResult(`${record.jobId} ${record.status} — ${record.command}\nOutput was not retained across sessions.`, {
              jobId: record.jobId,
              command: record.command,
              status: record.status,
            });
          }
          return toolResult(`Unknown job ${jobId}`, {}, true);
        }
        const output = manager.output(jobId, LOGS_TAIL_BYTES) ?? {
          tail: "",
          totalBytes: 0,
          keptBytes: 0,
          droppedBytes: 0,
          tailTruncated: false,
        };
        return toolResult(formatJobText(view, output), {
          jobId: view.jobId,
          command: view.command,
          status: view.status,
          output,
        });
      }
      const jobId = params.job_id;
      if (!jobId) return toolResult("Missing job_id for action=cancel", {}, true);
      if (!manager.view(jobId)) {
        const record = lookupRestored(jobId);
        if (record) {
          return toolResult(`${record.jobId} is ${record.status} from an earlier session; nothing to cancel.`, {
            jobId: record.jobId,
            command: record.command,
            status: record.status,
          });
        }
        return toolResult(`Unknown job ${jobId}`, {}, true);
      }
      const view = await manager.cancel(jobId);
      if (!view) return toolResult(`Unknown job ${jobId}`, {}, true);
      const output = manager.output(jobId, LOGS_TAIL_BYTES) ?? {
        tail: "",
        totalBytes: 0,
        keptBytes: 0,
        droppedBytes: 0,
        tailTruncated: false,
      };
      return toolResult(formatJobText(view, output), {
        jobId: view.jobId,
        command: view.command,
        status: view.status,
        output,
      });
    },
  });

  pi.on("tool_call", async (event) => {
    if (event.toolName !== TOOL_NAME) return;
    const input = event.input as { action?: string; job_id?: string };
    if (input.action === "logs" && input.job_id !== undefined) {
      const view = manager.view(input.job_id);
      if (view?.status === "running") {
        return {
          block: true,
          terminate: true,
          reason: `Job ${view.jobId} is still running (${((Date.now() - view.startedAt) / 1000).toFixed(1)}s). ${NO_POLL}`,
        };
      }
    }
    if (input.action === "list") {
      const running = manager.views().filter((view) => view.status === "running");
      if (running.length > 0) {
        return { block: true, terminate: true, reason: `Still running: ${running.map((view) => view.jobId).join(", ")}. ${NO_POLL}` };
      }
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx;
    disposed = false;
    shuttingDown = false;
    reconstruct(ctx);
    notifyJobsChanged();
  });

  pi.on("session_tree", async (_event, ctx) => {
    activeCtx = ctx;
    reconstruct(ctx);
    notifyJobsChanged();
  });

  pi.on("session_shutdown", async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    pendingCompletions.length = 0;
    await manager.abortAll();
    disposed = true;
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
      for (const item of drained) {
        pi.sendMessage(item.message, { triggerTurn: true, deliverAs: "steer" });
      }
    }
  });
}
