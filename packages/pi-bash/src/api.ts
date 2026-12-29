import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROCESS_SNAPSHOT_EVENT = "pi-bash:processes:snapshot";
const PROCESS_REQUEST_EVENT = "pi-bash:processes:request";

const PROCESS_STATUSES = ["running", "completed", "failed", "interrupted", "timed_out"] as const;

export type ProcessStatus = (typeof PROCESS_STATUSES)[number];

export function parseProcessStatus(value: unknown): ProcessStatus | undefined {
  if (typeof value !== "string") return undefined;
  return (PROCESS_STATUSES as readonly string[]).includes(value) ? (value as ProcessStatus) : undefined;
}

export interface ProcessSummary {
  processId: string;
  command: string;
  status: ProcessStatus;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface ProcessLog {
  command: string;
  status: ProcessStatus;
  output: string;
}

interface ProcessSnapshot {
  processes: readonly ProcessSummary[];
}

type ProcessRequest =
  | { kind: "list"; reply: (processes: readonly ProcessSummary[]) => void }
  | { kind: "log"; processId: string; reply: (log: ProcessLog | undefined) => void };

function parseProcessSummary(value: unknown): ProcessSummary | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as {
    processId?: unknown;
    command?: unknown;
    status?: unknown;
    startedAt?: unknown;
    finishedAt?: unknown;
    durationMs?: unknown;
  };
  const status = parseProcessStatus(entry.status);
  if (typeof entry.processId !== "string" || typeof entry.command !== "string" || status === undefined) return undefined;
  return {
    processId: entry.processId,
    command: entry.command,
    status,
    ...(typeof entry.startedAt === "number" ? { startedAt: entry.startedAt } : {}),
    ...(typeof entry.finishedAt === "number" ? { finishedAt: entry.finishedAt } : {}),
    ...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {}),
  };
}

function parseProcessSummaries(value: unknown): readonly ProcessSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const processes: ProcessSummary[] = [];
  for (const item of value) {
    const process = parseProcessSummary(item);
    if (process !== undefined) processes.push(process);
  }
  return processes;
}

function parseProcessSnapshot(value: unknown): ProcessSnapshot | undefined {
  if (typeof value !== "object" || value === null || !("processes" in value)) return undefined;
  const processes = parseProcessSummaries(value.processes);
  if (processes === undefined) return undefined;
  return { processes };
}

function parseProcessLog(value: unknown): ProcessLog | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as { command?: unknown; status?: unknown; output?: unknown };
  const status = parseProcessStatus(entry.status);
  if (typeof entry.command !== "string" || status === undefined || typeof entry.output !== "string") return undefined;
  return { command: entry.command, status, output: entry.output };
}

function parseProcessRequest(value: unknown): ProcessRequest | undefined {
  if (typeof value !== "object" || value === null || !("kind" in value) || !("reply" in value)) return undefined;
  if (typeof value.reply !== "function") return undefined;
  if (value.kind === "list") {
    return { kind: "list", reply: value.reply as (processes: readonly ProcessSummary[]) => void };
  }
  if (value.kind === "log" && "processId" in value && typeof value.processId === "string") {
    return { kind: value.kind, processId: value.processId, reply: value.reply as (log: ProcessLog | undefined) => void };
  }
  return undefined;
}

export function publishProcesses(pi: ExtensionAPI, processes: readonly ProcessSummary[]): void {
  pi.events.emit(PROCESS_SNAPSHOT_EVENT, { processes } satisfies ProcessSnapshot);
}

export function watchProcesses(pi: ExtensionAPI, listener: (processes: readonly ProcessSummary[]) => void): () => void {
  return pi.events.on(PROCESS_SNAPSHOT_EVENT, (value) => {
    const snapshot = parseProcessSnapshot(value);
    if (snapshot !== undefined) listener(snapshot.processes);
  });
}

export function requestProcessList(pi: ExtensionAPI): readonly ProcessSummary[] | undefined {
  let processes: readonly ProcessSummary[] | undefined;
  const outgoing: ProcessRequest = {
    kind: "list",
    reply: (value) => {
      processes = parseProcessSummaries(value);
    },
  };
  pi.events.emit(PROCESS_REQUEST_EVENT, outgoing);
  return processes;
}

export function requestProcessLog(pi: ExtensionAPI, processId: string): ProcessLog | undefined {
  let log: ProcessLog | undefined;
  const outgoing: ProcessRequest = {
    kind: "log",
    processId,
    reply: (value) => {
      log = parseProcessLog(value);
    },
  };
  pi.events.emit(PROCESS_REQUEST_EVENT, outgoing);
  return log;
}

export function serveProcesses(
  pi: ExtensionAPI,
  handlers: { list: () => readonly ProcessSummary[]; log: (processId: string) => ProcessLog | undefined },
): void {
  pi.events.on(PROCESS_REQUEST_EVENT, (value) => {
    const request = parseProcessRequest(value);
    if (request === undefined) return;
    if (request.kind === "list") request.reply(handlers.list());
    else request.reply(handlers.log(request.processId));
  });
}
