import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import {
  type BashOperations,
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { prepareShellArguments } from "./bash.ts";
import { checkShellCommand, type ShellChecker, type ShellCheckers } from "./shell-check.ts";

const nuToolSchema = Type.Object({
  command: Type.String({ description: "Nushell command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

interface IdeDiagnostic {
  type?: string;
  severity?: string;
  message?: string;
  span?: { start?: number; end?: number };
}

interface NuDiagnostic {
  readonly message: string;
  readonly start: number;
  readonly end: number;
}

interface NushellSetup {
  readonly path: string | undefined;
  readonly checkers: ShellCheckers;
  readonly notice: () => string;
  readonly isChecking: () => boolean;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = env[name];
  if (exact !== undefined || process.platform !== "win32") return exact;
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function executableNames(name: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32" || /\.[^./\\]+$/.test(name)) return [name];
  const extensions = (environmentValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return [name, ...extensions.map((extension) => `${name}${extension.toLowerCase()}`)];
}

function resolveNuExecutable(requestedPath?: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  const executableName = requestedPath ?? "nu";
  const hasDirectory = isAbsolute(executableName) || executableName.includes("/") || executableName.includes("\\");
  if (hasDirectory) {
    const candidate = isAbsolute(executableName) ? executableName : resolve(cwd, executableName);
    if (isExecutableFile(candidate)) return candidate;
    throw new Error(`Nushell executable not found or not executable: ${candidate}`);
  }
  for (const directory of (environmentValue(env, "PATH") ?? "").split(delimiter)) {
    for (const name of executableNames(executableName, env)) {
      const candidate = resolve(cwd, directory || ".", name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  const suffix = executableName === "nu" ? " Install Nushell." : "";
  throw new Error(`Nushell executable not found on PATH: ${executableName}.${suffix}`);
}

function parseDiagnostics(stdout: string): NuDiagnostic[] {
  const diagnostics: NuDiagnostic[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const record = JSON.parse(trimmed) as IdeDiagnostic;
      if (record.type === "diagnostic" && record.severity === "Error" && typeof record.message === "string") {
        diagnostics.push({
          message: record.message,
          start: record.span?.start ?? 0,
          end: record.span?.end ?? record.span?.start ?? 0,
        });
      }
    } catch {}
  }
  return diagnostics;
}

function runIdeCheck(nuPath: string, command: string): { diagnostics?: NuDiagnostic[]; error?: string } {
  const file = join(tmpdir(), `pi-nu-${randomUUID()}.nu`);
  writeFileSync(file, command, "utf8");
  try {
    const result = spawnSync(nuPath, ["--ide-check", "100", file], { encoding: "utf8", timeout: 5_000 });
    if (result.error) return { error: result.error.message };
    if (result.status !== 0) return { error: (result.stderr || result.stdout || `exit code ${result.status}`).trim() };
    return { diagnostics: parseDiagnostics(result.stdout ?? "") };
  } finally {
    try {
      unlinkSync(file);
    } catch {}
  }
}

function formatDiagnostics(command: string, diagnostics: readonly NuDiagnostic[]): string {
  const commandLines = command.split("\n");
  const blocks = diagnostics.map((diagnostic) => {
    const before = command.slice(0, diagnostic.start);
    const line = before.split("\n").length;
    const lineStart = before.lastIndexOf("\n") + 1;
    const column = diagnostic.start - lineStart + 1;
    const sourceLine = commandLines[line - 1] ?? "";
    const lineEnd = lineStart + sourceLine.length;
    const caretEnd = Math.min(Math.max(diagnostic.end, diagnostic.start + 1), lineEnd);
    const caretLength = Math.max(1, caretEnd - diagnostic.start);
    return `${diagnostic.message} (line ${line}, column ${column})\n  ${sourceLine}\n  ${" ".repeat(column - 1)}${"^".repeat(caretLength)}`;
  });
  return `Nushell syntax check failed; the command was not run.\n${blocks.join("\n")}`;
}

export function setupNushell(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): NushellSetup {
  let nuPath: string | undefined;
  try {
    nuPath = resolveNuExecutable(undefined, env, cwd);
  } catch {
    nuPath = undefined;
  }
  if (nuPath === undefined) {
    return {
      path: undefined,
      checkers: new Map(),
      notice: () => "Nushell not found on PATH: nushell syntax checking is off.",
      isChecking: () => false,
    };
  }
  const nu_path = nuPath;
  let probe: { isChecking: boolean; notice: string } | undefined;
  const ensureProbe = () => {
    if (probe !== undefined) return probe;
    const good = runIdeCheck(nu_path, 'print "ok"');
    const bad = runIdeCheck(nu_path, "ls | where");
    const isChecking =
      good.error === undefined &&
      good.diagnostics !== undefined &&
      good.diagnostics.length === 0 &&
      bad.error === undefined &&
      bad.diagnostics !== undefined &&
      bad.diagnostics.length > 0;
    probe = {
      isChecking,
      notice: isChecking
        ? "Nushell syntax checking is on (nu --ide-check)."
        : "Nushell syntax check probe failed: nushell syntax checking is off.",
    };
    return probe;
  };
  const checker: ShellChecker = {
    check(command: string): string | undefined {
      if (!ensureProbe().isChecking) return undefined;
      const result = runIdeCheck(nu_path, command);
      if (result.error !== undefined) return `Nushell syntax check failed to run: ${result.error}`;
      if (result.diagnostics === undefined || result.diagnostics.length === 0) return undefined;
      return formatDiagnostics(command, result.diagnostics);
    },
  };
  return {
    path: nu_path,
    checkers: new Map([["nu", checker]]),
    notice: () => ensureProbe().notice,
    isChecking: () => ensureProbe().isChecking,
  };
}

export function createNushellOperations(nuPath: string, checkers: ShellCheckers): BashOperations {
  const local = createLocalBashOperations({ shellPath: nuPath });
  return {
    async exec(command, cwd, options) {
      const check_error = checkShellCommand(checkers, "nu", command);
      if (check_error !== undefined) throw new Error(check_error);
      return local.exec(command, cwd, options);
    },
  };
}

export function createNuToolDefinition(cwd: string, operations: BashOperations, isChecking: boolean) {
  const definition = createBashToolDefinition(cwd, { operations });
  const promptGuidelines = [
    "The nu tool accepts Nushell syntax, not Bash syntax.",
    "You can inspect Pi session metadata in the nu tool through $env.PI_SESSION_ID and the other PI_* environment variables.",
  ];
  if (!isChecking) promptGuidelines.push("Nushell syntax checking is off for the nu tool.");
  return {
    ...definition,
    name: "nu",
    label: "nu",
    description: `Execute a Nushell command in the current working directory. Returns combined stdout and stderr. Output is truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temporary file. Optionally provide a timeout in seconds.`,
    promptSnippet: "Execute Nushell commands and structured-data pipelines",
    promptGuidelines,
    parameters: nuToolSchema,
    prepareArguments: (args: unknown) =>
      prepareShellArguments("nu", args, { command: "string", timeout: "seconds" }, ["command"]) as {
        command: string;
        timeout?: number;
      },
  };
}
