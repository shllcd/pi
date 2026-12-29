import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

const LOCK_STALE_MS = 10_000;
const UPDATE_TIMEOUT_MS = 300_000;
const LOCK_LEASE_MS = UPDATE_TIMEOUT_MS + 30_000;
const OUTPUT_TAIL_CHARS = 4000;
const OWNER_FILE = "owner.json";
const EXIT_GRACE_MS = 100;
const KILL_GRACE_MS = 200;
const HOSTNAME = hostname();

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

function write_state(state_path) {
  mkdirSync(dirname(state_path), { recursive: true });
  writeFileSync(state_path, JSON.stringify({ last_run_at: Date.now() }), { mode: 0o600 });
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

function is_pid_alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (is_error_code(error, "EPERM")) return true;
    if (is_error_code(error, "ESRCH")) return false;
    throw error;
  }
}

function is_same_host(owner) {
  return owner.hostname === undefined || owner.hostname === HOSTNAME;
}

function is_stale(lock_path) {
  let lock_stat;
  try {
    lock_stat = statSync(lock_path);
  } catch (error) {
    if (is_error_code(error, "ENOENT")) return true;
    throw error;
  }
  const now = Date.now();
  if (now - lock_stat.mtimeMs > LOCK_STALE_MS) return true;
  const owner = read_owner(lock_path);
  if (owner === undefined) return false;
  if (typeof owner.expires_at !== "number") {
    try {
      return now - statSync(join(lock_path, OWNER_FILE)).mtimeMs > LOCK_LEASE_MS;
    } catch (error) {
      if (is_error_code(error, "ENOENT")) return now - lock_stat.mtimeMs > LOCK_STALE_MS;
      throw error;
    }
  }
  if (now >= owner.expires_at) return true;
  return is_same_host(owner) && !is_pid_alive(owner.pid);
}

function kill_process_tree(pid, signal = "SIGKILL") {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (is_error_code(error, "ESRCH")) return;
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function read_children(lock_path, token) {
  try {
    const value = JSON.parse(readFileSync(join(lock_path, `children-${token}.json`), "utf8"));
    return Array.isArray(value) ? value.filter((entry) => Number.isInteger(entry?.pid)) : [];
  } catch {
    return [];
  }
}

function write_children(lock_path, token, children) {
  if (read_owner(lock_path)?.token !== token) return;
  try {
    writeFileSync(join(lock_path, `children-${token}.json`), JSON.stringify([...children].map((child) => ({ pid: child.pid }))), {
      mode: 0o600,
    });
  } catch (error) {
    if (!is_error_code(error, "ENOENT")) throw error;
  }
}

function terminate_previous_owner(lock_path) {
  const owner = read_owner(lock_path);
  if (!owner || !is_same_host(owner)) return;
  for (const child of read_children(lock_path, owner.token)) kill_process_tree(child.pid);
  if (Number.isInteger(owner.pid) && owner.pid !== process.pid) kill_process_tree(owner.pid);
}

function remove_stale_lock(lock_path) {
  const recovery_path = `${lock_path}.recover`;
  try {
    mkdirSync(recovery_path);
  } catch (error) {
    if (!is_error_code(error, "EEXIST")) throw error;
    if (is_stale(recovery_path)) rmSync(recovery_path, { recursive: true, force: true });
    return false;
  }
  try {
    if (!is_stale(lock_path)) return false;
    terminate_previous_owner(lock_path);
    rmSync(lock_path, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(recovery_path, { recursive: true, force: true });
  }
}

function create_lock_handle(lock_path, token, expires_at, on_compromised) {
  let is_stopped = false;
  let is_released = false;
  let timer;
  const mark_compromised = (error) => {
    if (is_stopped) return;
    is_stopped = true;
    if (timer) clearInterval(timer);
    on_compromised(error);
  };
  timer = setInterval(
    () => {
      try {
        if (Date.now() >= expires_at) {
          mark_compromised(new Error("Update lease expired"));
          return;
        }
        if (read_owner(lock_path)?.token !== token) {
          mark_compromised(new Error("Update lock lost"));
          return;
        }
        const now = new Date();
        utimesSync(lock_path, now, now);
      } catch (error) {
        mark_compromised(error instanceof Error ? error : new Error(String(error)));
      }
    },
    Math.max(1000, Math.floor(LOCK_STALE_MS / 2)),
  );
  timer.unref();
  return {
    token,
    release() {
      if (is_released) return;
      is_released = true;
      is_stopped = true;
      if (timer) clearInterval(timer);
      if (read_owner(lock_path)?.token !== token) return;
      try {
        rmSync(lock_path, { recursive: true, force: true });
      } catch (error) {
        if (!is_error_code(error, "ENOENT")) throw error;
      }
    },
  };
}

function acquire_lock(lock_path, on_compromised) {
  mkdirSync(dirname(lock_path), { recursive: true });
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lock_path);
      const acquired_at = Date.now();
      const expires_at = acquired_at + LOCK_LEASE_MS;
      try {
        writeFileSync(
          join(lock_path, OWNER_FILE),
          JSON.stringify({ token, pid: process.pid, hostname: HOSTNAME, acquired_at, expires_at }),
          { mode: 0o600 },
        );
      } catch (error) {
        rmSync(lock_path, { recursive: true, force: true });
        throw error;
      }
      return create_lock_handle(lock_path, token, expires_at, on_compromised);
    } catch (error) {
      if (!is_error_code(error, "EEXIST")) throw error;
      if (attempt === 0 && remove_stale_lock(lock_path)) continue;
      return undefined;
    }
  }
  return undefined;
}

function run_step(request, step, active_children, lock_path, token) {
  return new Promise((resolve) => {
    const started_at = Date.now();
    const [command, ...prefix_args] = request.pi_command;
    write_journal(request.log_path, "step_start", { step: step.name, args: step.args });
    const child = spawn(command, [...prefix_args, ...step.args], {
      cwd: request.cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: request.agent_dir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    active_children.add(child);
    write_children(lock_path, token, active_children);
    let output = "";
    let is_settled = false;
    let is_exited = false;
    let exit_code = null;
    let exit_signal = null;
    let detail;
    let timed_out = false;
    let post_exit_timer;
    let timeout_timer;
    let force_timer;
    const append_output = (chunk) => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
    };
    const settle = () => {
      if (is_settled) return;
      is_settled = true;
      clearTimeout(post_exit_timer);
      clearTimeout(timeout_timer);
      clearTimeout(force_timer);
      active_children.delete(child);
      write_children(lock_path, token, active_children);
      kill_process_tree(child.pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const result = {
        step: step.name,
        exit_code,
        signal: exit_signal,
        timed_out,
        duration_ms: Date.now() - started_at,
        output: (detail ? `${output}\n${detail}` : output).trim().slice(-OUTPUT_TAIL_CHARS),
      };
      write_journal(request.log_path, "step_end", { ...result });
      resolve(result);
    };
    const arm_post_exit = () => {
      if (!is_exited || is_settled) return;
      clearTimeout(post_exit_timer);
      post_exit_timer = setTimeout(settle, EXIT_GRACE_MS);
    };
    child.stdout?.on("data", (chunk) => {
      append_output(chunk);
      if (is_exited) arm_post_exit();
    });
    child.stderr?.on("data", (chunk) => {
      append_output(chunk);
      if (is_exited) arm_post_exit();
    });
    child.once("error", (error) => {
      detail = error.message;
      is_exited = true;
      settle();
    });
    child.once("exit", (code, signal) => {
      is_exited = true;
      exit_code = code;
      exit_signal = signal;
      arm_post_exit();
    });
    child.once("close", (code, signal) => {
      if (!is_exited) {
        is_exited = true;
        exit_code = code;
        exit_signal = signal;
      }
      settle();
    });
    timeout_timer = setTimeout(() => {
      timed_out = true;
      detail = `Timed out after ${UPDATE_TIMEOUT_MS}ms`;
      kill_process_tree(child.pid);
      force_timer = setTimeout(() => {
        exit_signal = exit_signal ?? "SIGKILL";
        settle();
      }, KILL_GRACE_MS);
    }, UPDATE_TIMEOUT_MS);
  });
}

async function run_update(request) {
  const active_children = new Set();
  let is_compromised = false;
  let lock;
  try {
    lock = acquire_lock(request.lock_path, (error) => {
      is_compromised = true;
      write_journal(request.log_path, "compromised", { message: error.message });
      for (const child of active_children) kill_process_tree(child.pid);
    });
  } catch (error) {
    write_journal(request.log_path, "lock_error", { message: error_message(error) });
    return false;
  }
  if (!lock) {
    write_journal(request.log_path, "skipped_locked", {});
    return true;
  }
  try {
    write_journal(request.log_path, "start", { cwd: request.cwd, pi_command: request.pi_command });
    const results = await Promise.all(UPDATE_STEPS.map((step) => run_step(request, step, active_children, request.lock_path, lock.token)));
    const is_ok = !is_compromised && results.every((result) => result.exit_code === 0 && !result.timed_out);
    write_journal(request.log_path, "finish", {
      ok: is_ok,
      steps: results.map(({ step, exit_code, signal, timed_out, duration_ms }) => ({ step, exit_code, signal, timed_out, duration_ms })),
    });
    if (!is_compromised) write_state(request.state_path);
    return is_ok;
  } finally {
    lock.release();
  }
}

const payload = process.argv[2];
if (payload === undefined) throw new Error("Missing update request");
const request = JSON.parse(payload);
if (!(await run_update(request))) process.exitCode = 1;
