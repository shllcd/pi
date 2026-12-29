import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

import { getShellConfig, SHELL_COMMAND_ENV_VAR, type ShellConfig } from "@earendil-works/pi-coding-agent";

import type { ProcessStatus } from "./api.ts";

export interface ProcessOutput {
  tail: string;
  totalBytes: number;
  keptBytes: number;
  droppedBytes: number;
  tailTruncated: boolean;
}

export interface ProcessView {
  processId: string;
  command: string;
  status: ProcessStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  timeoutSec?: number;
}

interface StartProcessOptions {
  processId: string;
  command: string;
  cwd: string;
  timeoutSec?: number;
  env: NodeJS.ProcessEnv;
}

interface ProcessManagerOptions {
  outputLimitBytes: number;
  completionTailBytes: number;
  onStarted: (process: ProcessView) => void;
  onFinished: (process: ProcessView, output: ProcessOutput, shouldNotify: boolean) => void;
}

interface ProcessManager {
  start(options: StartProcessOptions): ProcessView;
  view(processId: string): ProcessView | undefined;
  views(): ProcessView[];
  output(processId: string, tailBytes: number): ProcessOutput | undefined;
  abortAll(): Promise<void>;
}

interface BufferedProcess {
  view: ProcessView;
  child: ChildProcess;
  pid?: number;
  ring: OutputRing;
  termination?: "aborted" | "timed_out";
  suppressNotification: boolean;
  finalized: boolean;
  exited: boolean;
  decodersFlushed: boolean;
  timeoutHandle?: NodeJS.Timeout;
  exitGraceHandle?: NodeJS.Timeout;
  killSafetyHandle?: NodeJS.Timeout;
  finishPromise: Promise<void>;
  resolveFinish: () => void;
  killPromise?: Promise<void>;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
}

class OutputRing {
  private chunks: { text: string; bytes: number }[] = [];
  private keptBytes = 0;
  private droppedBytes = 0;
  private totalBytes = 0;

  private readonly limitBytes: number;

  constructor(limitBytes: number) {
    this.limitBytes = limitBytes;
  }

  append(text: string): void {
    if (text === "") return;
    const bytes = Buffer.byteLength(text, "utf8");
    this.totalBytes += bytes;
    if (bytes >= this.limitBytes) {
      const kept = Buffer.from(text, "utf8").subarray(-this.limitBytes).toString("utf8");
      const keptBytes = Buffer.byteLength(kept, "utf8");
      this.chunks = [{ text: kept, bytes: keptBytes }];
      this.droppedBytes += this.keptBytes + bytes - keptBytes;
      this.keptBytes = keptBytes;
      return;
    }
    this.chunks.push({ text, bytes });
    this.keptBytes += bytes;
    while (this.keptBytes > this.limitBytes && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const excess = this.keptBytes - this.limitBytes;
      if (head.bytes <= excess) {
        this.chunks.shift();
        this.keptBytes -= head.bytes;
        this.droppedBytes += head.bytes;
      } else {
        const kept = Buffer.from(head.text, "utf8").subarray(excess).toString("utf8");
        const keptBytes = Buffer.byteLength(kept, "utf8");
        this.chunks[0] = { text: kept, bytes: keptBytes };
        this.droppedBytes += head.bytes - keptBytes;
        this.keptBytes -= head.bytes - keptBytes;
      }
    }
  }

  snapshot(tailBytes: number): ProcessOutput {
    const full = this.chunks.map((chunk) => chunk.text).join("");
    const fullBytes = Buffer.byteLength(full, "utf8");
    if (fullBytes <= tailBytes) {
      return {
        tail: full,
        totalBytes: this.totalBytes,
        keptBytes: this.keptBytes,
        droppedBytes: this.droppedBytes,
        tailTruncated: this.droppedBytes > 0,
      };
    }
    const tail = Buffer.from(full, "utf8").subarray(-tailBytes).toString("utf8");
    return {
      tail,
      totalBytes: this.totalBytes,
      keptBytes: this.keptBytes,
      droppedBytes: this.droppedBytes,
      tailTruncated: true,
    };
  }
}

function sanitizeOutput(raw: string): string {
  const stripped = stripVTControlCharacters(raw).replace(/\r/g, "");
  let clean = "";
  for (const char of stripped) {
    const code = char.codePointAt(0) ?? 0;
    if ((code < 32 && char !== "\n" && char !== "\t") || (code >= 0xfff9 && code <= 0xfffb)) continue;
    clean += char;
  }
  return clean;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  }
}

function stopAndKillGroup(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    return;
  }
  signalGroup(pid, "SIGSTOP");
  signalGroup(pid, "SIGKILL");
}

function terminateGroup(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    return;
  }
  signalGroup(pid, "SIGTERM");
}

function exitsIn(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function exitLabel(process: ProcessView): string {
  if (process.signal) return `terminated by ${process.signal}`;
  if (process.exitCode === null) return "no exit code";
  return `exit code ${process.exitCode}`;
}

export function formatProcessText(process: ProcessView, output: ProcessOutput): string {
  const lines: string[] = [];
  if (process.status === "running") {
    lines.push(`Background process ${process.processId} running after ${((Date.now() - process.startedAt) / 1000).toFixed(1)}s`);
  } else {
    lines.push(
      `Background process ${process.processId} ${process.status === "timed_out" ? "timed out" : process.status} (${exitLabel(process)}) after ${((process.durationMs ?? 0) / 1000).toFixed(1)}s`,
    );
  }
  const command = process.command.length > 400 ? `${process.command.slice(0, 400)}...` : process.command;
  lines.push(`Command: ${command}`);
  if (output.totalBytes === 0) {
    lines.push("Output: (no output)");
  } else if (output.tailTruncated) {
    lines.push(
      `Output tail (last ${formatBytes(Buffer.byteLength(output.tail, "utf8"))} of ${formatBytes(output.totalBytes)}; earlier output omitted):`,
    );
    lines.push(output.tail);
  } else {
    lines.push(`Output (${formatBytes(output.totalBytes)}):`);
    lines.push(output.tail);
  }
  return lines.join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function updateViewStatus(process: BufferedProcess): void {
  const view = process.view;
  if (process.termination === "timed_out") {
    view.status = "timed_out";
  } else if (process.termination === "aborted") {
    view.status = "interrupted";
  } else if (process.view.exitCode === null && process.view.signal) {
    view.status = "failed";
  } else if (process.view.exitCode === 0) {
    view.status = "completed";
  } else {
    view.status = "failed";
  }
}

export function createProcessManager(options: ProcessManagerOptions): ProcessManager {
  const processes = new Map<string, BufferedProcess>();
  let shellConfig: ShellConfig | undefined;

  const resolveShell = (): ShellConfig => {
    shellConfig ??= getShellConfig();
    return shellConfig;
  };

  const publishStarted = (process: BufferedProcess): void => {
    options.onStarted({ ...process.view });
  };

  const publishFinished = (process: BufferedProcess): void => {
    if (process.finalized) return;
    process.finalized = true;
    if (process.timeoutHandle) clearTimeout(process.timeoutHandle);
    if (process.exitGraceHandle) clearTimeout(process.exitGraceHandle);
    if (process.killSafetyHandle) clearTimeout(process.killSafetyHandle);
    updateViewStatus(process);
    const endedAt = Date.now();
    process.view.endedAt = endedAt;
    process.view.durationMs = Math.max(0, endedAt - process.view.startedAt);
    if (process.pid && process.exited) stopAndKillGroup(process.pid);
    const output = process.ring.snapshot(options.completionTailBytes);
    const shouldNotify =
      !process.suppressNotification &&
      (process.view.status === "completed" || process.view.status === "failed" || process.view.status === "timed_out");
    process.resolveFinish();
    options.onFinished({ ...process.view }, output, shouldNotify);
  };

  const flushDecoders = (process: BufferedProcess): void => {
    if (process.decodersFlushed) return;
    process.decodersFlushed = true;
    const out = sanitizeOutput(process.stdoutDecoder.end());
    const err = sanitizeOutput(process.stderrDecoder.end());
    if (out !== "") process.ring.append(out);
    if (err !== "") process.ring.append(err);
  };

  const attach = (process: BufferedProcess): void => {
    const child = process.child;

    const handleText = (text: string): void => {
      if (text === "" || process.finalized) return;
      process.ring.append(text);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      handleText(sanitizeOutput(process.stdoutDecoder.write(chunk)));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      handleText(sanitizeOutput(process.stderrDecoder.write(chunk)));
    });

    child.once("error", () => {
      if (process.finalized) return;
      process.view.status = "failed";
      flushDecoders(process);
      publishFinished(process);
    });

    child.once("exit", (code, signal) => {
      if (process.exited) return;
      process.exited = true;
      if (code !== null) process.view.exitCode = code;
      if (signal !== null) process.view.signal = signal;
      if (process.pid) stopAndKillGroup(process.pid);
      process.exitGraceHandle = setTimeout(() => {
        if (process.finalized) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        flushDecoders(process);
        publishFinished(process);
      }, 150);
    });

    child.once("close", (code, signal) => {
      if (code !== null) process.view.exitCode = code;
      if (signal !== null) process.view.signal = signal;
      if (!process.exited) {
        process.exited = true;
        if (process.pid) stopAndKillGroup(process.pid);
      }
      flushDecoders(process);
      publishFinished(process);
    });
  };

  const terminate = async (process: BufferedProcess, reason: "timed_out" | "aborted"): Promise<void> => {
    if (process.finalized) return;
    if (process.killPromise) {
      await process.killPromise;
      return;
    }
    process.termination = reason;
    if (reason !== "timed_out") process.suppressNotification = true;
    process.killPromise = (async () => {
      const pid = process.pid;
      if (pid && !process.exited) {
        terminateGroup(pid);
        await Promise.race([process.finishPromise, exitsIn(350)]);
        if (!process.exited) stopAndKillGroup(pid);
        await Promise.race([process.finishPromise, exitsIn(500)]);
      } else if (pid) {
        stopAndKillGroup(pid);
      }
      if (!process.finalized) {
        process.killSafetyHandle = setTimeout(() => {
          if (process.finalized) return;
          process.child.stdout?.destroy();
          process.child.stderr?.destroy();
          flushDecoders(process);
          publishFinished(process);
        }, 700);
        await process.finishPromise;
      }
    })();
    await process.killPromise;
  };

  return {
    start(startOptions: StartProcessOptions): ProcessView {
      const config = resolveShell();
      const transport = config.commandTransport ?? "argv";
      const args = transport === "argv" ? [...config.args, startOptions.command] : [...config.args];
      const env = transport === "env" ? { ...startOptions.env, [SHELL_COMMAND_ENV_VAR]: startOptions.command } : startOptions.env;
      const child = spawn(config.shell, args, {
        cwd: startOptions.cwd,
        env,
        detached: process.platform !== "win32",
        stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      if (transport === "stdin") {
        child.stdin?.on("error", () => {});
        child.stdin?.end(startOptions.command);
      }
      let resolveFinish!: () => void;
      const finishPromise = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });
      const startedAt = Date.now();
      const view: ProcessView = {
        processId: startOptions.processId,
        command: startOptions.command,
        status: "running",
        exitCode: null,
        signal: null,
        startedAt,
        timeoutSec: startOptions.timeoutSec,
      };
      const buffered: BufferedProcess = {
        view,
        child,
        pid: child.pid,
        ring: new OutputRing(options.outputLimitBytes),
        suppressNotification: false,
        finalized: false,
        exited: false,
        decodersFlushed: false,
        finishPromise,
        resolveFinish,
        stdoutDecoder: new StringDecoder(),
        stderrDecoder: new StringDecoder(),
      };
      processes.set(startOptions.processId, buffered);
      attach(buffered);
      if (startOptions.timeoutSec !== undefined) {
        buffered.timeoutHandle = setTimeout(() => {
          if (buffered.finalized) return;
          void terminate(buffered, "timed_out");
        }, startOptions.timeoutSec * 1000);
      }
      publishStarted(buffered);
      return { ...view };
    },

    view(processId: string): ProcessView | undefined {
      const process = processes.get(processId);
      return process ? { ...process.view } : undefined;
    },

    views(): ProcessView[] {
      return [...processes.values()].map((process) => ({ ...process.view }));
    },

    output(processId: string, tailBytes: number): ProcessOutput | undefined {
      const process = processes.get(processId);
      return process ? process.ring.snapshot(tailBytes) : undefined;
    },

    async abortAll(): Promise<void> {
      const running = [...processes.values()].filter((process) => !process.finalized);
      await Promise.all(running.map((process) => terminate(process, "aborted")));
    },
  };
}
