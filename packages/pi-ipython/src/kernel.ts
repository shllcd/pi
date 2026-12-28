import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Readable } from "node:stream";

import { killProcessGroup, ProcessJournal } from "./journal.ts";
import {
  computeInterruptionTransition,
  computeRestartTransition,
  type NamespaceEntry,
  type RestoreReport,
  type RuntimeState,
  type SnapshotPayload,
  type StateTransition,
} from "./namespace.ts";

const INTERRUPT_GRACE_MS = 1_000;
const READY_TIMEOUT_MS = 10_000;
const MAX_STREAM_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface CellResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly result?: string;
  readonly error?: string;
  readonly durationMs: number;
  readonly manifest: readonly NamespaceEntry[];
  readonly generation: number;
  readonly cell: number;
  readonly transition?: StateTransition;
}

export interface StateView {
  readonly manifest: readonly NamespaceEntry[];
  readonly generation: number;
  readonly cell: number;
  readonly transition?: StateTransition;
}

export interface ToolBridge {
  (name: string, args: unknown, signal: AbortSignal | undefined): Promise<unknown>;
}

export interface ExecuteOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly callTool?: ToolBridge;
}

interface PendingCell {
  resolve: (value: RawCellResult) => void;
  reject: (error: Error) => void;
}

interface PendingRestore {
  resolve: (value: RestoreReport) => void;
  reject: (error: Error) => void;
}

interface RawCellResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly result?: string;
  readonly error?: string;
  readonly state?: RuntimeState;
}

interface ProtocolFrame {
  event?: string;
  id?: unknown;
  rid?: string;
  status?: string;
  text?: string;
  ename?: string;
  evalue?: string;
  traceback?: string[];
  data?: { name?: string; args?: unknown };
  state?: unknown;
  report?: unknown;
  targets?: unknown;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseState(value: unknown): RuntimeState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const state: {
    manifest?: NamespaceEntry[];
    snapshot?: SnapshotPayload | null;
    interrupted?: boolean;
    targets?: string[];
    removed?: string[];
  } = {};
  if (Array.isArray(record.manifest)) state.manifest = record.manifest as NamespaceEntry[];
  if (Object.prototype.hasOwnProperty.call(record, "snapshot")) {
    if (record.snapshot === null) {
      state.snapshot = null;
    } else if (record.snapshot && typeof record.snapshot === "object") {
      const snapshot = record.snapshot as Record<string, unknown>;
      if (snapshot.mode === "whole" || snapshot.mode === "names") state.snapshot = snapshot as unknown as SnapshotPayload;
    }
  }
  if (typeof record.interrupted === "boolean") state.interrupted = record.interrupted;
  if (Array.isArray(record.targets)) state.targets = stringArray(record.targets);
  if (Array.isArray(record.removed)) state.removed = stringArray(record.removed);
  return state;
}

function parseRestoreReport(value: unknown): RestoreReport {
  if (!value || typeof value !== "object") {
    return { restored: [], errors: { "*": "invalid restore report" }, manifest: [] };
  }
  const record = value as Record<string, unknown>;
  const errors: Record<string, string> = {};
  if (record.errors && typeof record.errors === "object") {
    for (const [key, entry] of Object.entries(record.errors as Record<string, unknown>)) {
      if (typeof entry === "string") errors[key] = entry;
    }
  }
  return {
    restored: stringArray(record.restored),
    errors,
    manifest: Array.isArray(record.manifest) ? (record.manifest as NamespaceEntry[]) : [],
  };
}

function mergeTransitions(base: StateTransition | undefined, interruption: StateTransition | undefined): StateTransition | undefined {
  if (!base) return interruption;
  if (!interruption) return base;
  return {
    ...base,
    gone: [...base.gone, ...interruption.gone],
    stale: [...base.stale, ...interruption.stale],
  };
}

export class PythonKernel {
  private child: ChildProcess | undefined;
  private readyPromise: Promise<void> | undefined;
  private readyResolve: (() => void) | undefined;
  private readyReject: ((error: Error) => void) | undefined;
  private readonly pending = new Map<string, PendingCell>();
  private readonly pendingRestore = new Map<string, PendingRestore>();
  private activeId: string | undefined;
  private activeStdout = "";
  private activeStderr = "";
  private activeResult: string | undefined;
  private activeError: string | undefined;
  private activeTargets: string[] = [];
  private pendingInterruptedTargets: string[] = [];
  private lineParts: string[] = [];
  private stateLost = false;
  private abortController: AbortController | undefined;
  private bridge: ToolBridge | undefined;
  private readonly journal: ProcessJournal;
  private generation = 0;
  private cellCounter = 0;
  private needsRestore = false;
  private manifest: NamespaceEntry[] = [];
  private snapshot: SnapshotPayload | null = null;

  constructor(
    private readonly python: string,
    private readonly runtimePath: string,
    private readonly cwd: string,
    journalDirectory: string,
    stateDirectory: string,
  ) {
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    this.journal = new ProcessJournal(journalDirectory);
  }

  private appendOutput(kind: "stdout" | "stderr", chunk: string): void {
    if (!this.activeId) return;
    if (kind === "stdout") {
      this.activeStdout += chunk;
      if (Buffer.byteLength(this.activeStdout) > MAX_STREAM_BYTES) {
        this.activeStdout = Buffer.from(this.activeStdout).subarray(-MAX_STREAM_BYTES).toString("utf8");
      }
    } else {
      this.activeStderr += chunk;
      if (Buffer.byteLength(this.activeStderr) > MAX_STREAM_BYTES) {
        this.activeStderr = Buffer.from(this.activeStderr).subarray(-MAX_STREAM_BYTES).toString("utf8");
      }
    }
  }

  private handleHostRequest(rid: string, data: { name?: string; args?: unknown }): void {
    const reply = (payload: Record<string, unknown>) => {
      try {
        this.child?.stdin?.write(`${JSON.stringify({ type: "host_reply", id: rid, data: payload })}\n`);
      } catch {}
    };
    const bridge = this.bridge;
    if (!bridge) {
      reply({ status: "error", error: "No session context for tool calls" });
      return;
    }
    void bridge(data.name ?? "", data.args ?? {}, this.abortController?.signal).then(
      (value) => reply({ status: "ok", result: value ?? null }),
      (error: unknown) => reply({ status: "error", error: error instanceof Error ? error.message : String(error) }),
    );
  }

  private handleFrame(frame: ProtocolFrame): void {
    if (frame.event === "ready") {
      const resolve = this.readyResolve;
      this.readyResolve = undefined;
      this.readyReject = undefined;
      resolve?.();
      return;
    }
    if (frame.event === "host_request") {
      this.handleHostRequest(frame.rid ?? "", frame.data ?? {});
      return;
    }
    if (frame.event === "restore_result") {
      const pending = typeof frame.id === "string" ? this.pendingRestore.get(frame.id) : undefined;
      if (!pending) return;
      this.pendingRestore.delete(frame.id as string);
      pending.resolve(parseRestoreReport(frame.report));
      return;
    }
    if (frame.event === "cell_start") {
      if (typeof frame.id === "string" && frame.id === this.activeId) {
        this.activeTargets = stringArray(frame.targets);
      }
      return;
    }
    if (frame.event === "stdout" || frame.event === "stderr") {
      if (typeof frame.id === "string" && frame.id === this.activeId) {
        this.appendOutput(frame.event, String(frame.text ?? ""));
      }
      return;
    }
    const rid = typeof frame.id === "string" ? frame.id : this.activeId;
    if (!rid) return;
    if (frame.event === "result") {
      this.activeResult = String(frame.text ?? "");
      return;
    }
    if (frame.event === "error") {
      const traceback = Array.isArray(frame.traceback) ? frame.traceback.join("") : `${frame.ename}: ${frame.evalue}`;
      this.activeError = traceback.replace(/\n$/, "");
      return;
    }
    if (frame.event === "done") {
      const pending = this.pending.get(rid);
      if (!pending) return;
      this.pending.delete(rid);
      const state = parseState(frame.state);
      const resolved = {
        ok: frame.status === "ok",
        stdout: this.activeStdout,
        stderr: this.activeStderr,
        result: this.activeResult,
        error: this.activeError,
        state,
      };
      this.activeId = undefined;
      this.activeTargets = [];
      this.activeResult = undefined;
      this.activeError = undefined;
      pending.resolve(resolved);
    }
  }

  private consumeLine(line: string): void {
    if (!line.trim()) return;
    try {
      this.handleFrame(JSON.parse(line) as ProtocolFrame);
    } catch {}
  }

  private start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    const restarting = this.generation > 0;
    this.lineParts = [];
    const child = spawn(this.python, ["-u", this.runtimePath], {
      cwd: this.cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TMPDIR: process.env.TMPDIR ?? "",
        LANG: process.env.LANG ?? "C.UTF-8",
        PYTHONUNBUFFERED: "1",
      },
    });
    this.child = child;
    this.stateLost = false;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => this.appendOutput("stdout", chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => this.appendOutput("stderr", chunk));
    const protocol = child.stdio[3] as Readable | null;
    protocol?.setEncoding("utf8").on("data", (chunk: string) => {
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf("\n", start);
        if (newline < 0) {
          if (start < chunk.length) this.lineParts.push(chunk.slice(start));
          break;
        }
        const part = chunk.slice(start, newline);
        let line: string;
        if (this.lineParts.length === 0) {
          line = part;
        } else {
          this.lineParts.push(part);
          line = this.lineParts.join("");
          this.lineParts = [];
        }
        this.consumeLine(line);
        start = newline + 1;
      }
    });
    child.on("exit", () => this.onExit(child, new Error("Python kernel exited")));
    child.on("error", (error) => this.onExit(child, error));
    if (child.pid) this.journal.record(child.pid, true);
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(`Python kernel did not become ready within ${READY_TIMEOUT_MS / 1000} seconds`);
        reject(error);
        if (child.pid) killProcessGroup(child.pid);
      }, READY_TIMEOUT_MS);
      this.readyResolve = () => {
        clearTimeout(timer);
        this.generation += 1;
        if (restarting) this.needsRestore = true;
        resolve();
      };
      this.readyReject = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
    return this.readyPromise;
  }

  private captureInterruptedTargets(): void {
    if (this.activeId) this.pendingInterruptedTargets = [...this.activeTargets];
  }

  private onExit(child: ChildProcess, error: Error): void {
    if (child.pid) this.journal.record(child.pid, false);
    if (this.child !== child) return;
    this.captureInterruptedTargets();
    for (const [, pending] of this.pending) pending.reject(error);
    this.pending.clear();
    for (const [, pending] of this.pendingRestore) pending.reject(error);
    this.pendingRestore.clear();
    this.readyReject?.(error);
    this.readyReject = undefined;
    this.readyResolve = undefined;
    this.child = undefined;
    this.readyPromise = undefined;
    this.activeId = undefined;
    this.activeTargets = [];
    this.lineParts = [];
    this.stateLost = true;
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child?.pid) {
      this.journal.remove();
      return;
    }
    const pid = child.pid;
    this.journal.record(pid, false);
    this.child = undefined;
    this.readyPromise = undefined;
    for (const [, pending] of this.pending) pending.reject(new Error("Python kernel shut down"));
    this.pending.clear();
    for (const [, pending] of this.pendingRestore) pending.reject(new Error("Python kernel shut down"));
    this.pendingRestore.clear();
    this.activeId = undefined;
    this.activeTargets = [];
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.stdin?.write(`${JSON.stringify({ type: "shutdown" })}\n`);
          child.stdin?.end();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    killProcessGroup(pid);
    this.journal.remove();
  }

  private sendRestore(snapshot: SnapshotPayload | null, metadata: readonly NamespaceEntry[]): Promise<RestoreReport> {
    const child = this.child;
    if (!child?.stdin) return Promise.reject(new Error("Python kernel not running"));
    const rid = randomUUID();
    const promise = new Promise<RestoreReport>((resolve, reject) => {
      this.pendingRestore.set(rid, { resolve, reject });
    });
    try {
      child.stdin.write(`${JSON.stringify({ type: "restore", id: rid, restore: { snapshot, metadata } })}\n`);
    } catch (error) {
      this.pendingRestore.delete(rid);
      throw error;
    }
    return promise;
  }

  private applyState(state: RuntimeState): void {
    if (state.manifest) this.manifest = [...state.manifest];
    if (Object.prototype.hasOwnProperty.call(state, "snapshot")) this.snapshot = state.snapshot ?? null;
  }

  private async restorePrevious(): Promise<StateTransition | undefined> {
    if (!this.needsRestore) return undefined;
    this.needsRestore = false;
    const previous = this.manifest;
    const previousGeneration = this.generation - 1;
    const interruptedTargets = this.pendingInterruptedTargets;
    this.pendingInterruptedTargets = [];
    let report: RestoreReport;
    try {
      report = await this.sendRestore(this.snapshot, previous);
    } catch (error) {
      report = {
        restored: [],
        errors: { "*": error instanceof Error ? error.message : String(error) },
        manifest: [],
      };
    }
    this.manifest = [...report.manifest];
    return computeRestartTransition(previous, report, interruptedTargets, previousGeneration, this.generation);
  }

  async inspectState(): Promise<StateView> {
    if (!this.child && this.generation === 0 && this.manifest.length === 0) {
      return { manifest: [], generation: 0, cell: this.cellCounter };
    }
    await this.start();
    let transition: StateTransition | undefined;
    if (this.needsRestore) transition = await this.restorePrevious();
    return {
      manifest: this.manifest,
      generation: this.generation,
      cell: this.cellCounter,
      ...(transition ? { transition } : {}),
    };
  }

  async execute(code: string, options: ExecuteOptions): Promise<CellResult> {
    const startedAt = performance.now();
    if (options.signal?.aborted) {
      return {
        ok: false,
        stdout: "",
        stderr: "",
        error: "Python cell aborted",
        durationMs: 0,
        manifest: this.manifest,
        generation: this.generation,
        cell: this.cellCounter,
      };
    }
    try {
      await this.start();
    } catch (error) {
      return {
        ok: false,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startedAt,
        manifest: this.manifest,
        generation: this.generation,
        cell: this.cellCounter,
      };
    }
    let transition: StateTransition | undefined;
    if (this.needsRestore) transition = await this.restorePrevious();
    if (options.signal?.aborted) {
      return {
        ok: false,
        stdout: "",
        stderr: "",
        error: "Python cell aborted",
        durationMs: performance.now() - startedAt,
        manifest: this.manifest,
        generation: this.generation,
        cell: this.cellCounter,
        ...(transition ? { transition } : {}),
      };
    }
    const child = this.child;
    if (!child?.stdin) {
      return {
        ok: false,
        stdout: "",
        stderr: "",
        error: "Python kernel not running",
        durationMs: performance.now() - startedAt,
        manifest: this.manifest,
        generation: this.generation,
        cell: this.cellCounter,
        ...(transition ? { transition } : {}),
      };
    }
    const rid = randomUUID();
    const cell = ++this.cellCounter;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const previousManifest = this.manifest;
    this.activeId = rid;
    this.activeStdout = "";
    this.activeStderr = "";
    this.activeResult = undefined;
    this.activeError = undefined;
    this.activeTargets = [];
    this.bridge = options.callTool;
    const abortController = new AbortController();
    this.abortController = abortController;
    let timedOut = false;
    let cancelled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const pendingResult = new Promise<RawCellResult>((resolve, reject) => {
      this.pending.set(rid, { resolve, reject });
    });
    const abortCell = (reason: "timed out" | "aborted", abortError: Error) => {
      abortController.abort(abortError);
      try {
        child.stdin?.write(`${JSON.stringify({ type: "interrupt", id: rid })}\n`);
      } catch {}
      const pending = this.pending.get(rid);
      graceTimer = setTimeout(() => {
        this.captureInterruptedTargets();
        this.pending.delete(rid);
        if (child.pid && this.child === child) {
          killProcessGroup(child.pid);
          this.child = undefined;
          this.readyPromise = undefined;
          this.stateLost = true;
        }
        pending?.reject(new Error(`Python cell ${reason} and did not stop`));
      }, INTERRUPT_GRACE_MS);
    };
    const onTimeout = () => {
      timedOut = true;
      abortCell("timed out", new Error("timeout"));
    };
    const onAbort = () => {
      cancelled = true;
      abortCell("aborted", new Error("aborted"));
    };
    const timeoutTimer = setTimeout(onTimeout, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    try {
      child.stdin.write(`${JSON.stringify({ type: "execute", id: rid, code, cell })}\n`);
      const raw = await pendingResult;
      const rawState = raw.state;
      if (rawState) this.applyState(rawState);
      if (rawState?.interrupted) {
        const interrupted = computeInterruptionTransition(
          previousManifest,
          this.manifest,
          rawState.removed ?? [],
          rawState.targets ?? [],
          this.generation,
        );
        transition = mergeTransitions(transition, interrupted);
      }
      const error = timedOut ? `Python cell timed out after ${timeoutMs} ms` : cancelled ? "Python cell aborted" : raw.error;
      return {
        ...raw,
        ok: raw.ok && !timedOut && !cancelled,
        error,
        durationMs: performance.now() - startedAt,
        manifest: this.manifest,
        generation: this.generation,
        cell,
        ...(transition ? { transition } : {}),
      };
    } catch (error) {
      const lost = this.stateLost || this.child === undefined;
      if (lost) {
        this.captureInterruptedTargets();
        try {
          if (!this.child) await this.start();
          const recovered = await this.restorePrevious();
          transition = mergeTransitions(transition, recovered);
        } catch (recoveryError) {
          const reason = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
          const previous = this.manifest;
          const interrupted = computeRestartTransition(
            previous,
            { restored: [], errors: { "*": `restart failed: ${reason}` }, manifest: [] },
            this.pendingInterruptedTargets,
            Math.max(0, this.generation - 1),
            this.generation,
          );
          transition = mergeTransitions(transition, interrupted);
          this.manifest = [];
          this.snapshot = null;
          this.needsRestore = false;
          this.pendingInterruptedTargets = [];
        }
      }
      return {
        ok: false,
        stdout: this.activeStdout,
        stderr: this.activeStderr,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - startedAt,
        manifest: this.manifest,
        generation: this.generation,
        cell,
        ...(transition ? { transition } : {}),
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      this.pending.delete(rid);
      this.activeId = undefined;
      this.activeTargets = [];
      this.bridge = undefined;
      this.abortController = undefined;
    }
  }
}
