import { appendFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

const TRACE_PATH = join(getAgentDir(), "pi-compaction.jsonl");
export const TRACE_PATH_LABEL = TRACE_PATH.startsWith(homedir()) ? `~${TRACE_PATH.slice(homedir().length)}` : TRACE_PATH;
const MAX_TRACE_BYTES = 5_000_000;

export type Trigger = "manual" | "threshold" | "preflight" | "between-tools" | "overflow" | "expiry";
export type CompactionSource = "core" | "preflight" | "between-tools" | "expiry";

export interface TraceUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
}

export interface CompactTrace {
  event: "compact";
  trigger: Trigger;
  source?: CompactionSource;
  model: string;
  outcome: "cached" | "rollover" | "fallback" | "cancelled";
  reason?: string;
  mismatch?: { captured?: string; rebuilt?: string };
  tokensBefore: number;
  cwd: string;
  sessionFile?: string;
  lastRequest?: { secondsAgo: number; messages: number; promptTokens?: number; newMessages: number };
  cache?: {
    lifetimeSeconds?: number;
    source?: string;
    expiresInSeconds?: number;
    usable?: boolean;
    unusableReason?: string;
    evidenceSecondsAgo?: number;
  };
  request?: {
    thinking: string;
    bridgeFork: boolean;
    toolChoiceNone: boolean;
    sharedPrefix: boolean;
    maxTokens?: number;
    estimatedInput?: number;
  };
  response?: { stopReason: string; seconds: number; usage: TraceUsage; summaryChars: number; error?: string };
  piEstimate?: { input: number; cost: number };
  cutoff?: { firstKeptEntryId: string; keptMessages: number };
}

export interface ResultTrace {
  event: "result";
  trigger: Trigger;
  by: "extension" | "pi";
  entryId?: string;
  tokensBefore: number;
  usage?: TraceUsage;
  summaryChars: number;
}

export interface FailedTrace {
  event: "failed";
  trigger: Trigger;
  aborted: boolean;
  error?: string;
}

export interface ExpiryTrace {
  event: "expiry";
  action: "compact" | "skip";
  reason?: string;
  secondsLeft: number;
  contextTokens?: number;
}

export interface TriggerTrace {
  event: "trigger";
  trigger: Trigger;
  source: CompactionSource;
  action: "compact" | "skip" | "defer";
  reason?: string;
  tokens?: number;
  threshold?: number;
}

export type TraceEvent = CompactTrace | ResultTrace | FailedTrace | ExpiryTrace | TriggerTrace;
export type TraceRecord = TraceEvent & { at: string; session: string };
export function appendTrace(record: TraceRecord): void {
  try {
    if (statSync(TRACE_PATH).size > MAX_TRACE_BYTES) renameSync(TRACE_PATH, `${TRACE_PATH}.1`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  appendFileSync(TRACE_PATH, `${JSON.stringify(record)}\n`);
}

const TRIGGER_LABELS: Record<Trigger, string> = {
  manual: "/compact",
  threshold: "auto-compaction",
  preflight: "preflight auto-compaction",
  "between-tools": "between-tool-batch auto-compaction",
  overflow: "overflow recovery",
  expiry: "compact before expiry",
};

function cacheShare(usage: TraceUsage): string {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const pct = prompt > 0 ? Math.floor((100 * usage.cacheRead) / prompt) : 0;
  return `${pct}% of ${formatTokens(prompt)} from cache, ${formatTokens(usage.output)} out`;
}

function formatCost(cost: number): string {
  return `$${Number(cost.toPrecision(2))}`;
}

export function comparison(record: CompactTrace): { text: string; ratio: number } | undefined {
  const { piEstimate, response } = record;
  if (record.outcome !== "cached" || !piEstimate || !response) return undefined;
  const { usage } = response;
  const priced = piEstimate.cost > 0;
  const ratio = priced ? usage.cost / piEstimate.cost : (usage.input + usage.cacheWrite) / piEstimate.input;
  const delta =
    ratio <= 0.95
      ? `${Math.round(100 * (1 - ratio))}% less`
      : ratio < 1.05
        ? "about the same"
        : ratio < 2
          ? `${Math.round(100 * (ratio - 1))}% more`
          : `${ratio.toFixed(1)}× as much`;
  const text = priced
    ? `vs Pi's compaction: ${delta}, ${formatCost(usage.cost)} instead of ~${formatCost(piEstimate.cost)} (it sends ~${formatTokens(piEstimate.input)} tokens, none from cache)`
    : `vs Pi's compaction: ${delta}, ${formatTokens(usage.input + usage.cacheWrite)} tokens not from cache instead of ~${formatTokens(piEstimate.input)}`;
  return { text, ratio };
}

export function formatRemaining(ms: number): string {
  if (ms <= 0) return "cache cold";
  const seconds = Math.ceil(ms / 1000);
  if (seconds >= 120) return `⏱ ${Math.floor(seconds / 60)}m`;
  return `⏱ ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatTokens(count: number): string {
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

export function formatDuration(ms: number): string {
  return ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;
}

export function describeTrace(record: TraceRecord): string {
  const time = new Date(record.at).toLocaleTimeString([], { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  switch (record.event) {
    case "compact": {
      const what = TRIGGER_LABELS[record.trigger];
      if (record.outcome === "cached" && record.response) {
        const { usage, seconds, summaryChars } = record.response;
        return `${time} ${what}: cached, ${cacheShare(usage)}, ${seconds.toFixed(1)}s, summary ${summaryChars} chars`;
      }
      if (record.outcome === "rollover") {
        return `${time} ${what}: rollover without summary, ${formatTokens(record.tokensBefore)} tokens omitted`;
      }
      const then = record.outcome === "fallback" ? "Pi's compaction" : "cancelled";
      const usage = record.response?.usage;
      const spent =
        usage && usage.input + usage.cacheRead + usage.cacheWrite > 0
          ? ` (the summary request used ${cacheShare(usage)}, ${formatCost(usage.cost)})`
          : "";
      return `${time} ${what}: ${then}, ${record.reason}${spent}`;
    }
    case "result":
      return record.by === "pi"
        ? `${time}   Pi's compaction saved${record.usage ? `: ${cacheShare(record.usage)}, ${formatCost(record.usage.cost)}` : ""}, summary ${record.summaryChars} chars`
        : `${time}   saved, ${formatTokens(record.tokensBefore)} tokens summarized`;
    case "failed":
      return `${time} ${TRIGGER_LABELS[record.trigger]}: ${record.aborted ? "aborted" : (record.error ?? "failed")}`;
    case "expiry":
      return record.action === "compact"
        ? `${time} cache expires in ${record.secondsLeft}s: compacting ${formatTokens(record.contextTokens ?? 0)} tokens`
        : `${time} cache expires in ${record.secondsLeft}s: not compacting, ${record.reason}`;
    case "trigger": {
      const what = TRIGGER_LABELS[record.trigger];
      const tokens =
        record.tokens === undefined
          ? ""
          : ` at ${formatTokens(record.tokens)} tokens${record.threshold === undefined ? "" : ` (threshold ${formatTokens(record.threshold)})`}`;
      return `${time} ${what}: ${record.action}${tokens}${record.reason ? `, ${record.reason}` : ""}`;
    }
  }
}

export function traceDetails(record: CompactTrace): string[] {
  const lines: string[] = [];
  const { cache, lastRequest, request, response, mismatch } = record;
  if (cache) {
    const lifetime =
      cache.lifetimeSeconds === undefined
        ? cache.usable === undefined
          ? "lifetime unknown"
          : `lifetime unknown, ${cache.usable ? "treated as usable" : "treated as unusable"}`
        : `lifetime ${formatDuration(cache.lifetimeSeconds * 1000)} (${cache.source})`;
    const left = cache.expiresInSeconds === undefined ? "" : `, ${formatDuration(cache.expiresInSeconds * 1000)} left`;
    const evidence =
      cache.evidenceSecondsAgo === undefined ? "" : `, last cached use ${formatDuration(cache.evidenceSecondsAgo * 1000)} ago`;
    lines.push(`cache: ${lifetime}${left}${evidence}`);
    if (cache.unusableReason) lines.push(`cache unusable: ${cache.unusableReason}`);
  }
  if (lastRequest) {
    const sent = lastRequest.promptTokens ? `, ${formatTokens(lastRequest.promptTokens)} prompt tokens` : "";
    lines.push(
      `last request: ${formatDuration(lastRequest.secondsAgo * 1000)} ago, ${lastRequest.messages} messages${sent}, ${lastRequest.newMessages} new since`,
    );
  }
  if (request) {
    const extras = [
      request.sharedPrefix ? "shared 12h prefix" : "",
      request.toolChoiceNone ? "tool_choice none" : "",
      request.bridgeFork ? "Claude Code fork" : "",
      request.maxTokens === undefined ? "" : `maxTokens ${request.maxTokens}`,
      request.estimatedInput === undefined ? "" : `input ~${formatTokens(request.estimatedInput)}`,
    ].filter(Boolean);
    lines.push(`request: thinking ${request.thinking}${extras.map((extra) => `, ${extra}`).join("")}`);
  }
  if (response?.error) lines.push(`error: ${response.error}`);
  if (mismatch?.captured !== undefined)
    lines.push(`last request had: ${mismatch.captured}`, `summary request had: ${mismatch.rebuilt ?? "(nothing)"}`);
  return lines;
}
