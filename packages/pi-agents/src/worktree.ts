import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface WorktreeInfo {
  path: string;
  branch: string;
  base: string;
}

async function git(pi: ExtensionAPI, cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await pi.exec("git", args, { cwd });
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

export async function createWorktree(pi: ExtensionAPI, cwd: string, id: string): Promise<WorktreeInfo> {
  const top = await git(pi, cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new Error(`isolation "worktree" requires a git repository: ${top.stderr.trim()}`);
  const base = top.stdout.trim();
  const branch = `pi-agent-${id}`;
  const path = join(tmpdir(), "pi-agents-worktrees", `${basename(base)}-${id}`);
  const added = await git(pi, base, ["worktree", "add", "-b", branch, path, "HEAD"]);
  if (added.code !== 0) throw new Error(`Could not create git worktree: ${added.stderr.trim() || added.stdout.trim()}`);
  return { path, branch, base };
}

export async function cleanupWorktree(pi: ExtensionAPI, worktree: WorktreeInfo): Promise<{ removed: boolean; dirty: boolean }> {
  const status = await git(pi, worktree.path, ["status", "--porcelain"]);
  if (status.code !== 0) return { removed: false, dirty: true };
  const dirty = status.stdout.trim() !== "";
  if (dirty) return { removed: false, dirty: true };
  const removed = await git(pi, worktree.base, ["worktree", "remove", worktree.path]);
  if (removed.code === 0) await git(pi, worktree.base, ["branch", "-D", worktree.branch]);
  return { removed: removed.code === 0, dirty: false };
}
