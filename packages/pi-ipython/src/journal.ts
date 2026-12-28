import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

interface JournalRecord {
  readonly hostPid: number;
  readonly pid: number;
  readonly startId?: string;
  readonly active: boolean;
}

function processStartId(pid: number): string | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const startTime = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = startTime.slice(startTime.lastIndexOf(")") + 2).split(" ");
    if (fields[19]) return `proc:${fields[19]}`;
  } catch {}
  const result = spawnSync(process.platform === "darwin" ? "/bin/ps" : "ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", LC_TIME: "C", LANG: "C", TZ: "UTC" },
  });
  const text = result.stdout.trim();
  return text ? `ps:${text}` : undefined;
}

function startTag(startId: string | undefined): string {
  return startId ? createHash("sha256").update(startId).digest("hex").slice(0, 16) : "unknown";
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  if (process.platform === "win32") return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

export class ProcessJournal {
  private readonly file: string;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, `${process.pid}-${startTag(processStartId(process.pid))}.jsonl`);
  }

  record(pid: number, active: boolean): void {
    const record: JournalRecord = {
      hostPid: process.pid,
      pid,
      ...(active ? { startId: processStartId(pid) } : {}),
      active,
    };
    try {
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {}
  }

  remove(): void {
    rmSync(this.file, { force: true });
  }
}

export function reapDeadHosts(directory: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^(\d+)-([a-f0-9]+|unknown)\.jsonl$/.exec(name);
    if (!match) continue;
    const hostPid = Number(match[1]);
    if (isProcessAlive(hostPid)) {
      const current = processStartId(hostPid);
      if (!current || match[2] === "unknown" || startTag(current) === match[2]) continue;
    }
    const file = join(directory, name);
    try {
      const latest = new Map<number, JournalRecord>();
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        try {
          const record = JSON.parse(line) as JournalRecord;
          latest.set(record.pid, record);
        } catch {}
      }
      for (const record of latest.values()) {
        if (!record.active || !isProcessAlive(record.pid)) continue;
        const current = processStartId(record.pid);
        if (record.startId && current && current !== record.startId) continue;
        killProcessGroup(record.pid);
      }
      rmSync(file, { force: true });
    } catch {}
  }
}
