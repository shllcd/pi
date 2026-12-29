import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WORKER_PATH = fileURLToPath(new URL("./worker.js", import.meta.url));
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function is_offline(): boolean {
  const value = process.env.PI_OFFLINE;
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function record_event(log_path: string, event: string, fields: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(log_path), { recursive: true });
    const record = { ts: Date.now(), pid: process.pid, event, ...fields };
    appendFileSync(log_path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {}
}

function read_last_run_at(state_path: string): number | undefined {
  try {
    const state = JSON.parse(readFileSync(state_path, "utf8")) as { last_run_at?: unknown };
    return typeof state.last_run_at === "number" ? state.last_run_at : undefined;
  } catch {
    return undefined;
  }
}

function resolve_pi_cli(entry_path: string | undefined): string | undefined {
  if (!entry_path) return undefined;
  let real_entry: string;
  try {
    real_entry = realpathSync(entry_path);
  } catch {
    return undefined;
  }
  let directory = dirname(real_entry);
  while (directory !== dirname(directory)) {
    const package_path = join(directory, "package.json");
    if (existsSync(package_path)) {
      let manifest: { name?: unknown; bin?: unknown };
      try {
        manifest = JSON.parse(readFileSync(package_path, "utf8"));
      } catch {
        return undefined;
      }
      if (manifest.name !== "@earendil-works/pi-coding-agent") return undefined;
      const bin = typeof manifest.bin === "string" ? manifest.bin : (manifest.bin as Record<string, unknown> | undefined)?.pi;
      if (typeof bin !== "string") return undefined;
      try {
        return realpathSync(resolve(directory, bin)) === real_entry ? entry_path : undefined;
      } catch {
        return undefined;
      }
    }
    directory = dirname(directory);
  }
  return undefined;
}

export default function auto_update_extension(pi: ExtensionAPI): void {
  let is_checked = false;
  pi.on("session_start", async (_event, ctx) => {
    if (is_checked) return;
    is_checked = true;
    if (is_offline()) return;
    const agent_dir = getAgentDir();
    const log_path = join(agent_dir, "pi-auto-update.log");
    const pi_entry = resolve_pi_cli(process.argv[1]);
    if (!pi_entry) {
      record_event(log_path, "skipped_host", { entry: process.argv[1] ?? null });
      return;
    }
    const state_path = join(agent_dir, "pi-auto-update.state.json");
    const last_run_at = read_last_run_at(state_path);
    if (last_run_at !== undefined && Date.now() - last_run_at < UPDATE_INTERVAL_MS) {
      record_event(log_path, "throttled", { last_run_at });
      return;
    }
    const request = {
      agent_dir,
      cwd: ctx.cwd,
      log_path,
      lock_path: join(agent_dir, "pi-auto-update.lock"),
      state_path,
      pi_command: [process.execPath, pi_entry],
    };
    const child = spawn(process.execPath, [WORKER_PATH, JSON.stringify(request)], {
      cwd: ctx.cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise<void>((resolve) => {
      let is_done = false;
      const finish = () => {
        if (is_done) return;
        is_done = true;
        resolve();
      };
      child.once("error", (error) => {
        record_event(log_path, "launch_error", { message: error.message });
        finish();
      });
      child.once("exit", finish);
    });
    child.unref();
  });
}
