import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

const LOCK_STALE_MS = 10_000;
const OUTPUT_TAIL_CHARS = 4000;
const OWNER_FILE = "owner.json";

const UPDATE_STEPS = [
  { name: "extensions", args: ["update", "--extensions"] },
  { name: "self", args: ["update", "--self"] },
];

function write_journal(log_path, event, fields) {
  mkdirSync(dirname(log_path), { recursive: true });
  const line = `${JSON.stringify({ ts: Date.now(), pid: process.pid, event, ...fields })}\n`;
  const descriptor = openSync(log_path, "a", 0o600);
  try {
    writeSync(descriptor, line);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function error_message(error) {
  return error instanceof Error ? error.message : String(error);
}

function is_error_code(error, code) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function read_owner(lock_path) {
  try {
    return JSON.parse(readFileSync(join(lock_path, OWNER_FILE), "utf8"));
  } catch (error) {
    if (is_error_code(error, "ENOENT") || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function is_stale(lock_path, stale_ms) {
  try {
    return Date.now() - statSync(lock_path).mtimeMs > stale_ms;
  } catch (error) {
    if (is_error_code(error, "ENOENT")) return true;
    throw error;
  }
}

function remove_stale_lock(lock_path, stale_ms) {
  const recovery_path = `${lock_path}.recover`;
  try {
    mkdirSync(recovery_path);
  } catch (error) {
    if (!is_error_code(error, "EEXIST")) throw error;
    if (is_stale(recovery_path, stale_ms)) rmSync(recovery_path, { recursive: true, force: true });
    return false;
  }
  try {
    if (!is_stale(lock_path, stale_ms)) return false;
    rmSync(lock_path, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(recovery_path, { recursive: true, force: true });
  }
}

function create_lock_handle(lock_path, token, stale_ms, on_compromised) {
  let is_released = false;
  let timer;
  const mark_compromised = (error) => {
    if (is_released) return;
    is_released = true;
    if (timer) clearInterval(timer);
    on_compromised(error);
  };
  timer = setInterval(
    () => {
      try {
        const owner = read_owner(lock_path);
        if (owner?.token !== token) {
          mark_compromised(new Error("Update lock lost"));
          return;
        }
        const now = new Date();
        utimesSync(lock_path, now, now);
      } catch (error) {
        mark_compromised(error instanceof Error ? error : new Error(String(error)));
      }
    },
    Math.max(1000, Math.floor(stale_ms / 2)),
  );
  timer.unref();
  return () => {
    if (is_released) return;
    is_released = true;
    if (timer) clearInterval(timer);
    const owner = read_owner(lock_path);
    if (owner?.token !== token) return;
    try {
      rmSync(lock_path, { recursive: true, force: true });
    } catch (error) {
      if (!is_error_code(error, "ENOENT")) throw error;
    }
  };
}

function acquire_lock(lock_path, stale_ms, on_compromised) {
  mkdirSync(dirname(lock_path), { recursive: true });
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lock_path);
      try {
        writeFileSync(join(lock_path, OWNER_FILE), JSON.stringify({ token, pid: process.pid }), { mode: 0o600 });
      } catch (error) {
        rmSync(lock_path, { recursive: true, force: true });
        throw error;
      }
      return create_lock_handle(lock_path, token, stale_ms, on_compromised);
    } catch (error) {
      if (!is_error_code(error, "EEXIST")) throw error;
      if (attempt === 0 && remove_stale_lock(lock_path, stale_ms)) continue;
      return undefined;
    }
  }
  return undefined;
}

function run_step(request, step, active_children) {
  return new Promise((resolve) => {
    const started_at = Date.now();
    const [command, ...prefix_args] = request.pi_command;
    write_journal(request.log_path, "step_start", { step: step.name, args: step.args });
    const child = spawn(command, [...prefix_args, ...step.args], {
      cwd: request.cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: request.agent_dir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    active_children.add(child);
    let output = "";
    let is_settled = false;
    const append_output = (chunk) => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
    };
    const settle = (exit_code, signal, detail) => {
      if (is_settled) return;
      is_settled = true;
      active_children.delete(child);
      const result = {
        step: step.name,
        exit_code,
        signal,
        duration_ms: Date.now() - started_at,
        output: (detail ? `${output}\n${detail}` : output).trim().slice(-OUTPUT_TAIL_CHARS),
      };
      write_journal(request.log_path, "step_end", { ...result });
      resolve(result);
    };
    child.stdout?.on("data", append_output);
    child.stderr?.on("data", append_output);
    child.once("error", (error) => settle(null, null, error.message));
    child.once("close", (code, signal) => settle(code, signal));
  });
}

async function run_update(request) {
  const active_children = new Set();
  let is_compromised = false;
  let release;
  try {
    release = acquire_lock(request.lock_path, LOCK_STALE_MS, (error) => {
      is_compromised = true;
      write_journal(request.log_path, "compromised", { message: error.message });
      for (const child of active_children) child.kill();
    });
  } catch (error) {
    write_journal(request.log_path, "lock_error", { message: error_message(error) });
    return false;
  }
  if (!release) {
    write_journal(request.log_path, "skipped_locked", {});
    return true;
  }
  try {
    write_journal(request.log_path, "start", { cwd: request.cwd, pi_command: request.pi_command });
    const results = await Promise.all(UPDATE_STEPS.map((step) => run_step(request, step, active_children)));
    const is_ok = !is_compromised && results.every((result) => result.exit_code === 0);
    write_journal(request.log_path, "finish", {
      ok: is_ok,
      steps: results.map(({ step, exit_code, signal, duration_ms }) => ({ step, exit_code, signal, duration_ms })),
    });
    return is_ok;
  } finally {
    release();
  }
}

const payload = process.argv[2];
if (payload === undefined) throw new Error("Missing update request");
const request = JSON.parse(payload);
if (!(await run_update(request))) process.exitCode = 1;
