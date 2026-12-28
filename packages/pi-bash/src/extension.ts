import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ExtensionAPI, getShellConfig, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_OUTPUT_CHARS = 12_000;
const KILL_GRACE_MS = 2_000;
const MAX_LONG_COMMAND_MS = 30_000;
const IS_WINDOWS = process.platform === "win32";

interface ShellRun {
  readonly exit_code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly is_timed_out: boolean;
  readonly is_aborted: boolean;
  readonly seconds: number;
  readonly output: string;
  readonly output_file: string;
}

interface BashDetails {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly seconds: number;
  readonly fullOutputPath: string | undefined;
}

type BashEnv = Record<string, string | undefined>;

const bashSchema = Type.Object({
  command: Type.String({ description: "Bash command to run" }),
  timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_MS / 1000})` })),
});

function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        if (parts[index] !== "") return parts[index];
      }
      return "";
    })
    .join("\n");
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function truncateMiddle(text: string, limit: number, full_path?: string): string {
  if (text.length <= limit) return text;
  const head_budget = Math.floor(limit / 3);
  const tail_budget = limit - head_budget;
  let head_end = text.lastIndexOf("\n", head_budget);
  if (head_end < head_budget / 2) head_end = head_budget;
  else head_end += 1;
  let tail_start = text.indexOf("\n", text.length - tail_budget);
  if (tail_start === -1 || tail_start - (text.length - tail_budget) > tail_budget / 2) tail_start = text.length - tail_budget;
  else tail_start += 1;
  const head = text.slice(0, head_end);
  const tail = text.slice(tail_start);
  const first_omitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
  const total_lines = countLines(text);
  const last_omitted = total_lines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tail_start - 1] === "\n" ? 0 : 1);
  const omitted_chars = tail_start - head_end;
  const where = full_path
    ? ` Full output (${total_lines} lines): ${full_path}. Search it with grep -n PATTERN ${full_path}, or print a range with sed -n 'START,ENDp' ${full_path}.`
    : "";
  const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omitted_chars} chars omitted (lines ${first_omitted}-${Math.max(first_omitted, last_omitted)} of ${total_lines}).${where} ...]\n`;
  return head + marker + tail;
}

function groupMembers(pgid: number): number[] {
  if (existsSync("/proc/self/stat")) {
    const pids: number[] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (Number(fields[2]) === pgid) pids.push(Number(entry));
      } catch {}
    }
    return pids;
  }
  const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
  return (ps.stdout || "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, group]) => group === pgid && pid > 0)
    .map(([pid]) => pid);
}

function isBackgroundJob(pid: number): boolean {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
    return mask !== undefined && (BigInt(`0x${mask}`) & (1n << 1n)) !== 0n;
  } catch {
    return false;
  }
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {}
}

async function stopForeground(pgid: number, has_exited: () => boolean): Promise<void> {
  sendSignal(-pgid, "SIGINT");
  const deadline = Date.now() + KILL_GRACE_MS;
  while (!has_exited() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (has_exited()) return;
  for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) sendSignal(pid, "SIGKILL");
  sendSignal(pgid, "SIGKILL");
}

function killTree(pid: number): void {
  spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
    stdio: "ignore",
    windowsHide: true,
  }).once("error", () => {});
}

function formatSeconds(seconds: number): string {
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

function gitFallbackEnv(cwd: string, base_env: BashEnv): BashEnv {
  const has = (key: string) => spawnSync("git", ["config", "--get", key], { cwd, encoding: "utf8", timeout: 3_000 }).stdout?.trim();
  if (has("user.email") && has("user.name")) return {};
  if (spawnSync("git", ["--version"], { timeout: 3_000 }).status !== 0) return {};
  const raw_count = Number(base_env.GIT_CONFIG_COUNT ?? 0);
  const count = Number.isInteger(raw_count) && raw_count >= 0 ? raw_count : 0;
  return {
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: "user.name",
    [`GIT_CONFIG_VALUE_${count}`]: base_env.GIT_AUTHOR_NAME || "pi",
    [`GIT_CONFIG_KEY_${count + 1}`]: "user.email",
    [`GIT_CONFIG_VALUE_${count + 1}`]: base_env.GIT_AUTHOR_EMAIL || "pi@localhost",
  };
}

function createBashTool(base_env: BashEnv, git_env: BashEnv, output_dir: string): ToolDefinition<typeof bashSchema, BashDetails> {
  async function runShell(command: string, cwd: string, timeout_ms: number, abort: AbortSignal | undefined): Promise<ShellRun> {
    mkdirSync(output_dir, { recursive: true });
    const output_file = join(output_dir, `run-${randomUUID()}.log`);
    const fd = openSync(output_file, "w");
    const started_at = Date.now();
    const shell_config = IS_WINDOWS ? getShellConfig(SettingsManager.create(cwd).getShellPath()) : { shell: "bash", args: ["-c"] };
    const via_stdin = shell_config.commandTransport === "stdin";
    const via_env = shell_config.commandTransport === "env";
    const spawn_args = via_stdin || via_env ? shell_config.args : [...shell_config.args, command];
    const env: BashEnv = { ...base_env, ...git_env };
    if (via_env) env.PI_BASH_COMMAND = command;
    const child = spawn(shell_config.shell, spawn_args, {
      cwd,
      detached: !IS_WINDOWS,
      windowsHide: true,
      stdio: [via_stdin ? "pipe" : "ignore", fd, fd],
      env,
    });
    closeSync(fd);
    if (via_stdin) child.stdin?.on("error", () => {}).end(command);
    let has_exited = false;
    let is_timed_out = false;
    let is_aborted = false;
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        has_exited = true;
        resolve({ code, signal });
      });
    });
    const pgid = child.pid as number;
    const timer = setTimeout(() => {
      is_timed_out = true;
      if (IS_WINDOWS) killTree(pgid);
      else void stopForeground(pgid, () => has_exited);
    }, timeout_ms);
    const onAbort = () => {
      is_aborted = true;
      if (IS_WINDOWS) killTree(pgid);
      else sendSignal(-pgid, "SIGKILL");
    };
    abort?.addEventListener("abort", onAbort, { once: true });
    try {
      const { code, signal } = await done;
      const size = statSync(output_file).size;
      const buffer = Buffer.alloc(size);
      const read_fd = openSync(output_file, "r");
      try {
        let offset = 0;
        while (offset < size) {
          const bytes_read = readSync(read_fd, buffer, offset, size - offset, offset);
          if (bytes_read <= 0) break;
          offset += bytes_read;
        }
      } finally {
        closeSync(read_fd);
      }
      return {
        exit_code: code,
        signal,
        is_timed_out,
        is_aborted,
        seconds: (Date.now() - started_at) / 1000,
        output: buffer.toString("utf8"),
        output_file,
      };
    } finally {
      clearTimeout(timer);
      abort?.removeEventListener("abort", onAbort);
    }
  }

  return {
    name: "bash",
    label: "bash",
    description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_MS / 1000}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
    promptSnippet: "Run bash commands",
    parameters: bashSchema,
    async execute(_tool_call_id, params, abort, _on_update, ctx) {
      const requested_timeout = params.timeout;
      if (requested_timeout !== undefined && (!Number.isFinite(requested_timeout) || requested_timeout <= 0)) {
        throw new Error(
          `Invalid timeout ${requested_timeout}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_MS / 1000}, max ${MAX_TIMEOUT_MS / 1000}).`,
        );
      }
      const timeout_ms = Math.min((requested_timeout ?? DEFAULT_TIMEOUT_MS / 1000) * 1000, MAX_TIMEOUT_MS);
      const cwd = ctx.cwd || process.cwd();
      if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
      const run = await runShell(params.command, cwd, timeout_ms, abort);
      let full_path: string | undefined;
      let output = collapseCarriageReturns(run.output);
      if (output.length > MAX_OUTPUT_CHARS) {
        full_path = run.output_file.replace(/\.log$/, ".full.log");
        copyFileSync(run.output_file, full_path);
      }
      try {
        unlinkSync(run.output_file);
      } catch {}
      output = truncateMiddle(output, MAX_OUTPUT_CHARS, full_path);
      const notes: string[] = [];
      if (run.is_aborted) notes.push("[command aborted]");
      else if (run.is_timed_out) {
        notes.push(
          `[timed out after ${formatSeconds(timeout_ms / 1000)}: the command was stopped; ${IS_WINDOWS ? "so were background jobs it started" : "background jobs it started are still running"}. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
        );
      } else if (run.exit_code !== 0) {
        notes.push(run.exit_code === null ? `[killed by ${run.signal}]` : `[exit code ${run.exit_code}]`);
      }
      if (!run.is_timed_out && run.seconds * 1000 >= MAX_LONG_COMMAND_MS) notes.push(`[took ${formatSeconds(run.seconds)}]`);
      const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
      const text = notes.length > 0 ? `${body}\n${notes.join(" ")}` : body;
      return {
        content: [{ type: "text", text }],
        details: { exitCode: run.exit_code, timedOut: run.is_timed_out, seconds: run.seconds, fullOutputPath: full_path },
        isError: run.is_aborted || run.is_timed_out || run.exit_code !== 0,
      };
    },
  };
}

const HARNESS_GUIDELINES = `<harness_guidelines>
- No one will answer questions: work until the task is fully done and verify the result.
- Run tests and builds in the foreground with a larger timeout if needed. If a background job tool is available, use it for long-running commands whose output you need during the session; jobs it owns may be stopped when Pi exits. Servers, daemons, or workers that must survive Pi exiting must be started detached from bash (nohup CMD > LOG 2>&1 &, save the pid) and verified alive.
- Use read rather than cat or sed. When calls do not depend on each other, make them together in one response.
- Prefer the facts the task and its files give you over your own assumptions.
- Before finishing, reread the task and check that every requirement it states (names, signatures, files, formats, outputs) is met.
</harness_guidelines>`;

export default function harnessExtension(pi: ExtensionAPI): void {
  const base_env: BashEnv = { ...process.env };
  const git_env = gitFallbackEnv(process.cwd(), base_env);
  const output_dir = join(tmpdir(), "pi-bash-output");
  pi.registerTool(createBashTool(base_env, git_env, output_dir));
  pi.on("before_agent_start", (event) => ({
    systemPrompt: event.systemPrompt.includes("<harness_guidelines>")
      ? event.systemPrompt
      : `${event.systemPrompt}\n\n${HARNESS_GUIDELINES}`,
  }));
}
