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
import { stripVTControlCharacters } from "node:util";

import { getShellConfig, SettingsManager, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { ProcessView } from "./background.ts";
import { checkShellCommand, type ShellCheckers } from "./shell-check.ts";

const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
const KILL_GRACE_MS = 2_000;
const MAX_LONG_COMMAND_MS = 30_000;
const IS_WINDOWS = process.platform === "win32";
const BACKGROUND_PROCESS_GUIDANCE =
  "After starting a background process, continue with other work; one completion message with exit status and output tail wakes you when it finishes.";

interface BashSettings {
  readonly timeoutSeconds: number;
  readonly maxOutputChars: number;
  readonly outputDir: string;
}

export function readBashSettings(env: NodeJS.ProcessEnv): BashSettings {
  return {
    timeoutSeconds: positiveEnvNumber(env.PI_BASH_TIMEOUT, 300),
    maxOutputChars: positiveEnvNumber(env.PI_BASH_MAX_OUTPUT_CHARS, 12_000),
    outputDir: env.PI_BASH_OUTPUT_DIR || join(tmpdir(), "pi-bash-output"),
  };
}

function positiveEnvNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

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
  readonly processId?: string;
  readonly command?: string;
  readonly status?: string;
}

export type BashEnv = Record<string, string | undefined>;

const SHELL_ALIASES: Record<string, string> = {
  cmd: "command",
  script: "command",
  timeout_seconds: "timeout",
  timeoutSeconds: "timeout",
  timeout_sec: "timeout",
};

export function prepareShellArguments(tool: string, args: unknown, params: Record<string, string>, required: readonly string[]): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  const prepared: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const [from, to] of Object.entries(SHELL_ALIASES)) {
    if (from in prepared && !(to in prepared)) prepared[to] = prepared[from];
    if (from in prepared) delete prepared[from];
  }
  if (typeof prepared.timeout === "string" && /^\d+(\.\d+)?$/.test(prepared.timeout)) {
    prepared.timeout = Number(prepared.timeout);
  }
  const missing = required.filter((name) => prepared[name] === undefined);
  if (missing.length === 0) return prepared;
  const unknown = Object.keys(prepared).filter((key) => !(key in params));
  const expected = Object.entries(params)
    .map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
    .join(", ");
  throw new Error(
    `${tool}: missing required argument ${missing.map((name) => `"${name}"`).join(", ")}.` +
      (unknown.length > 0 ? ` Unknown argument ${unknown.map((name) => `"${name}"`).join(", ")}.` : "") +
      ` ${tool} takes: ${expected}.`,
  );
}

function bashSchema(settings: BashSettings) {
  return Type.Object({
    command: Type.String({ description: "Bash command to run" }),
    timeout: Type.Optional(
      Type.Number({
        description: `Seconds before the command is stopped (default ${settings.timeoutSeconds}; background processes have no default)`,
      }),
    ),
    background: Type.Optional(
      Type.Boolean({
        description: "Run the command as a background process and return immediately with a process id",
      }),
    ),
  });
}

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

function isBackgroundProcess(pid: number): boolean {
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
  for (const pid of groupMembers(pgid)) if (!isBackgroundProcess(pid)) sendSignal(pid, "SIGKILL");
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

function compactCommand(command: string): string {
  const single_line = command.replace(/\s+/g, " ");
  return single_line.length > 160 ? `${single_line.slice(0, 157)}...` : single_line;
}

export function gitFallbackEnv(cwd: string, base_env: BashEnv): BashEnv {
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

function sessionEnv(base_env: BashEnv, ctx: ExtensionToolContext | undefined): BashEnv {
  const env: BashEnv = { ...base_env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  if (ctx?.sessionManager) {
    env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
    const session_file = ctx.sessionManager.getSessionFile();
    if (session_file) env.PI_SESSION_FILE = session_file;
    if (ctx.model) {
      env.PI_PROVIDER = ctx.model.provider;
      env.PI_MODEL = ctx.model.id;
    }
    if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  }
  return env;
}

interface BashToolDeps {
  readonly settings: BashSettings;
  readonly baseEnv: BashEnv;
  readonly gitEnv: () => BashEnv;
  readonly shellCheckers: ShellCheckers;
  readonly startBackgroundProcess: (command: string, cwd: string, timeoutSec: number | undefined, env: BashEnv) => ProcessView;
}

export function createBashTool(deps: BashToolDeps): ToolDefinition<ReturnType<typeof bashSchema>, BashDetails> {
  const { settings } = deps;
  const schema = bashSchema(settings);

  async function runShell(
    command: string,
    cwd: string,
    timeout_ms: number,
    abort: AbortSignal | undefined,
    env: BashEnv,
  ): Promise<ShellRun> {
    mkdirSync(settings.outputDir, { recursive: true });
    const output_file = join(settings.outputDir, `run-${randomUUID()}.log`);
    const fd = openSync(output_file, "w");
    const started_at = Date.now();
    const shell_config = IS_WINDOWS ? getShellConfig(SettingsManager.create(cwd).getShellPath()) : { shell: "bash", args: ["-c"] };
    const via_stdin = shell_config.commandTransport === "stdin";
    const via_env = shell_config.commandTransport === "env";
    const spawn_args = via_stdin || via_env ? shell_config.args : [...shell_config.args, command];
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
    description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. With background: true the command runs as a background process and returns its process id immediately; ${BACKGROUND_PROCESS_GUIDANCE} Foreground commands are stopped after ${settings.timeoutSeconds}s unless timeout is set; background processes have no default timeout. On timeout background processes it started may have stopped too. Output over ${settings.maxOutputChars} chars keeps the start and end, and the full output is saved to a file.`,
    promptSnippet: "Run bash commands",
    promptGuidelines: [
      `Use bash with background: true only when a command may exceed the bash timeout or when you have other independent work to do while it runs; otherwise run the command in the foreground because background adds a notification turn. Never call time.sleep/asyncio.sleep or run sleep inside a foreground tool. For Python waits, write a script file and start it with bash background: true (\`python3 path/to/script.py\`). ${BACKGROUND_PROCESS_GUIDANCE} Background processes are stopped when Pi exits; use detached bash for daemons that must survive the session.`,
      "You can inspect PI_* environment variables for current model and session details.",
    ],
    parameters: schema,
    prepareArguments: (args: unknown) =>
      prepareShellArguments("bash", args, { command: "string", timeout: "seconds", background: "boolean" }, ["command"]) as {
        command: string;
        timeout?: number;
        background?: boolean;
      },
    async execute(_tool_call_id, params, abort, _on_update, ctx) {
      const requested_timeout = params.timeout;
      if (requested_timeout !== undefined && (!Number.isFinite(requested_timeout) || requested_timeout <= 0)) {
        throw new Error(
          `Invalid timeout ${requested_timeout}: give a positive number of seconds (default ${settings.timeoutSeconds}, max ${MAX_TIMEOUT_SECONDS}).`,
        );
      }
      const cwd = ctx?.cwd || process.cwd();
      if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
      const check_error = checkShellCommand(deps.shellCheckers, "bash", params.command);
      if (check_error !== undefined) throw new Error(check_error);
      const env: BashEnv = { ...sessionEnv(deps.baseEnv, ctx), ...deps.gitEnv() };
      if (params.background) {
        if (abort?.aborted) {
          return {
            content: [{ type: "text", text: "Aborted before start" }],
            details: { exitCode: null, timedOut: false, seconds: 0, fullOutputPath: undefined },
            isError: true,
          };
        }
        const view = deps.startBackgroundProcess(params.command, cwd, requested_timeout, env);
        const timeout_note = view.timeoutSec !== undefined ? ` with timeout ${view.timeoutSec}s` : "";
        return {
          content: [
            {
              type: "text",
              text: `Started ${view.processId}${timeout_note}: ${compactCommand(view.command)}\nRunning in the background. ${BACKGROUND_PROCESS_GUIDANCE}`,
            },
          ],
          details: {
            exitCode: null,
            timedOut: false,
            seconds: 0,
            fullOutputPath: undefined,
            processId: view.processId,
            command: view.command,
            status: view.status,
          },
        };
      }
      const timeout_ms = Math.min((requested_timeout ?? settings.timeoutSeconds) * 1000, MAX_TIMEOUT_SECONDS * 1000);
      const run = await runShell(params.command, cwd, timeout_ms, abort, env);
      let full_path: string | undefined;
      let output = stripVTControlCharacters(collapseCarriageReturns(run.output));
      if (output.length > settings.maxOutputChars) {
        full_path = run.output_file.replace(/\.log$/, ".full.log");
        copyFileSync(run.output_file, full_path);
      }
      try {
        unlinkSync(run.output_file);
      } catch {}
      output = truncateMiddle(output, settings.maxOutputChars, full_path);
      const notes: string[] = [];
      if (run.is_aborted) notes.push("[command aborted]");
      else if (run.is_timed_out) {
        const retry_timeout_seconds = Math.min(MAX_TIMEOUT_SECONDS, Math.ceil(timeout_ms / 1000) * 2);
        notes.push(
          `[timed out after ${formatSeconds(timeout_ms / 1000)}: the command was stopped; ${IS_WINDOWS ? "so were background processes it started" : "background processes it started may have stopped too"}. Retry with timeout: ${retry_timeout_seconds} (seconds), or run it in the background (background: true).]`,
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
