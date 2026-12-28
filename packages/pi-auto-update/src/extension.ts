import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WORKER_PATH = fileURLToPath(new URL("./worker.js", import.meta.url));

function is_offline(): boolean {
  const value = process.env.PI_OFFLINE;
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function record_launch_error(log_path: string, message: string): void {
  mkdirSync(dirname(log_path), { recursive: true });
  const record = { ts: Date.now(), pid: process.pid, event: "launch_error", message };
  appendFileSync(log_path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export default function auto_update_extension(pi: ExtensionAPI): void {
  let is_checked = false;
  pi.on("session_start", (_event, ctx) => {
    if (is_checked) return;
    is_checked = true;
    if (is_offline()) return;
    const agent_dir = getAgentDir();
    const log_path = join(agent_dir, "pi-auto-update.log");
    const entry_path = process.argv[1];
    const request = {
      agent_dir,
      cwd: ctx.cwd,
      log_path,
      lock_path: join(agent_dir, "pi-auto-update.lock"),
      pi_command: entry_path && existsSync(entry_path) ? [process.execPath, entry_path] : [process.execPath],
    };
    const child = spawn(process.execPath, [WORKER_PATH, JSON.stringify(request)], {
      cwd: ctx.cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", (error) => {
      try {
        record_launch_error(log_path, error.message);
      } catch {}
    });
    child.unref();
  });
}
