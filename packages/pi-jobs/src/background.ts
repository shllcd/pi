import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

import { getShellConfig, SHELL_COMMAND_ENV_VAR, type ShellConfig } from "@earendil-works/pi-coding-agent";

export type JobStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";

export interface JobOutput {
  tail: string;
  totalBytes: number;
  keptBytes: number;
  droppedBytes: number;
  tailTruncated: boolean;
}

export interface JobView {
  jobId: string;
  command: string;
  status: JobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  timeoutSec?: number;
}

export interface StartJobOptions {
  jobId: string;
  command: string;
  cwd: string;
  timeoutSec?: number;
}

export interface JobManagerOptions {
  env: NodeJS.ProcessEnv;
  outputLimitBytes: number;
  completionTailBytes: number;
  onStarted: (job: JobView) => void;
  onFinished: (job: JobView, output: JobOutput, shouldNotify: boolean) => void;
}

export interface JobManager {
  start(options: StartJobOptions): JobView;
  cancel(jobId: string): Promise<JobView | undefined>;
  view(jobId: string): JobView | undefined;
  views(): JobView[];
  output(jobId: string, tailBytes: number): JobOutput | undefined;
  abortAll(): Promise<void>;
}

interface BufferedJob {
  view: JobView;
  child: ChildProcess;
  pid?: number;
  ring: OutputRing;
  termination?: "cancelled" | "aborted" | "timed_out";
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

  constructor(private readonly limitBytes: number) {}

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

  snapshot(tailBytes: number): JobOutput {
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

export function sanitizeOutput(raw: string): string {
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

function exitLabel(job: JobView): string {
  if (job.signal) return `terminated by ${job.signal}`;
  if (job.exitCode === null) return "no exit code";
  return `exit code ${job.exitCode}`;
}

export function formatJobText(job: JobView, output: JobOutput): string {
  const lines: string[] = [];
  if (job.status === "running") {
    lines.push(`Job ${job.jobId} running after ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s`);
  } else {
    lines.push(
      `Job ${job.jobId} ${job.status === "timed_out" ? "timed out" : job.status} (${exitLabel(job)}) after ${((job.durationMs ?? 0) / 1000).toFixed(1)}s`,
    );
  }
  const command = job.command.length > 400 ? `${job.command.slice(0, 400)}...` : job.command;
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

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function updateViewStatus(job: BufferedJob): void {
  const view = job.view;
  if (job.termination === "timed_out") {
    view.status = "timed_out";
  } else if (job.termination === "cancelled" || job.termination === "aborted") {
    view.status = "cancelled";
  } else if (job.view.exitCode === null && job.view.signal) {
    view.status = "failed";
  } else if (job.view.exitCode === 0) {
    view.status = "completed";
  } else {
    view.status = "failed";
  }
}

export function createJobManager(options: JobManagerOptions): JobManager {
  const jobs = new Map<string, BufferedJob>();
  let shellConfig: ShellConfig | undefined;

  const resolveShell = (): ShellConfig => {
    shellConfig ??= getShellConfig();
    return shellConfig;
  };

  const publishStarted = (job: BufferedJob): void => {
    options.onStarted({ ...job.view });
  };

  const publishFinished = (job: BufferedJob): void => {
    if (job.finalized) return;
    job.finalized = true;
    if (job.timeoutHandle) clearTimeout(job.timeoutHandle);
    if (job.exitGraceHandle) clearTimeout(job.exitGraceHandle);
    if (job.killSafetyHandle) clearTimeout(job.killSafetyHandle);
    updateViewStatus(job);
    const endedAt = Date.now();
    job.view.endedAt = endedAt;
    job.view.durationMs = Math.max(0, endedAt - job.view.startedAt);
    if (job.pid && job.exited) stopAndKillGroup(job.pid);
    const output = job.ring.snapshot(options.completionTailBytes);
    const shouldNotify =
      !job.suppressNotification && (job.view.status === "completed" || job.view.status === "failed" || job.view.status === "timed_out");
    job.resolveFinish();
    options.onFinished({ ...job.view }, output, shouldNotify);
  };

  const flushDecoders = (job: BufferedJob): void => {
    if (job.decodersFlushed) return;
    job.decodersFlushed = true;
    const out = sanitizeOutput(job.stdoutDecoder.end());
    const err = sanitizeOutput(job.stderrDecoder.end());
    if (out !== "") job.ring.append(out);
    if (err !== "") job.ring.append(err);
  };

  const attach = (job: BufferedJob): void => {
    const child = job.child;

    const handleText = (text: string): void => {
      if (text === "" || job.finalized) return;
      job.ring.append(text);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      handleText(sanitizeOutput(job.stdoutDecoder.write(chunk)));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      handleText(sanitizeOutput(job.stderrDecoder.write(chunk)));
    });

    child.once("error", () => {
      if (job.finalized) return;
      job.view.status = "failed";
      flushDecoders(job);
      publishFinished(job);
    });

    child.once("exit", (code, signal) => {
      if (job.exited) return;
      job.exited = true;
      if (code !== null) job.view.exitCode = code;
      if (signal !== null) job.view.signal = signal;
      if (job.pid) stopAndKillGroup(job.pid);
      job.exitGraceHandle = setTimeout(() => {
        if (job.finalized) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        flushDecoders(job);
        publishFinished(job);
      }, 150);
    });

    child.once("close", (code, signal) => {
      if (code !== null) job.view.exitCode = code;
      if (signal !== null) job.view.signal = signal;
      if (!job.exited) {
        job.exited = true;
        if (job.pid) stopAndKillGroup(job.pid);
      }
      flushDecoders(job);
      publishFinished(job);
    });
  };

  const terminate = async (job: BufferedJob, reason: "cancelled" | "timed_out" | "aborted"): Promise<void> => {
    if (job.finalized) return;
    if (job.killPromise) {
      await job.killPromise;
      return;
    }
    job.termination = reason;
    if (reason !== "timed_out") job.suppressNotification = true;
    job.killPromise = (async () => {
      const pid = job.pid;
      if (pid && !job.exited) {
        terminateGroup(pid);
        await Promise.race([job.finishPromise, exitsIn(350)]);
        if (!job.exited) stopAndKillGroup(pid);
        await Promise.race([job.finishPromise, exitsIn(500)]);
      } else if (pid) {
        stopAndKillGroup(pid);
      }
      if (!job.finalized) {
        job.killSafetyHandle = setTimeout(() => {
          if (job.finalized) return;
          job.child.stdout?.destroy();
          job.child.stderr?.destroy();
          flushDecoders(job);
          publishFinished(job);
        }, 700);
        await job.finishPromise;
      }
    })();
    await job.killPromise;
  };

  return {
    start(startOptions: StartJobOptions): JobView {
      const config = resolveShell();
      const transport = config.commandTransport ?? "argv";
      const args = transport === "argv" ? [...config.args, startOptions.command] : [...config.args];
      const env = transport === "env" ? { ...options.env, [SHELL_COMMAND_ENV_VAR]: startOptions.command } : options.env;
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
      const view: JobView = {
        jobId: startOptions.jobId,
        command: startOptions.command,
        status: "running",
        exitCode: null,
        signal: null,
        startedAt,
        timeoutSec: startOptions.timeoutSec,
      };
      const job: BufferedJob = {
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
      jobs.set(startOptions.jobId, job);
      attach(job);
      if (startOptions.timeoutSec !== undefined) {
        job.timeoutHandle = setTimeout(() => {
          if (job.finalized) return;
          void terminate(job, "timed_out");
        }, startOptions.timeoutSec * 1000);
      }
      publishStarted(job);
      return { ...view };
    },

    async cancel(jobId: string): Promise<JobView | undefined> {
      const job = jobs.get(jobId);
      if (!job) return undefined;
      if (!job.finalized) {
        job.suppressNotification = true;
        await terminate(job, "cancelled");
      }
      return { ...job.view };
    },

    view(jobId: string): JobView | undefined {
      const job = jobs.get(jobId);
      return job ? { ...job.view } : undefined;
    },

    views(): JobView[] {
      return [...jobs.values()].map((job) => ({ ...job.view }));
    },

    output(jobId: string, tailBytes: number): JobOutput | undefined {
      const job = jobs.get(jobId);
      return job ? job.ring.snapshot(tailBytes) : undefined;
    },

    async abortAll(): Promise<void> {
      const running = [...jobs.values()].filter((job) => !job.finalized);
      await Promise.all(running.map((job) => terminate(job, "aborted")));
    },
  };
}
