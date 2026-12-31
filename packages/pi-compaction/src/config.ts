import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface CompactionConfig {
  thresholdPercent: number;
  autoCompactTokens: number;
  minContextTokens: number;
  cacheRetention: "short" | "long";
  compactBeforeExpiry: boolean;
  rolloverWithoutSummary: boolean;
  unknownCacheLifetimeSeconds: number;
  preflightFailure: "closed" | "open";
}

const DEFAULTS: CompactionConfig = {
  thresholdPercent: 78,
  autoCompactTokens: 300_000,
  minContextTokens: 140_000,
  cacheRetention: "long",
  compactBeforeExpiry: true,
  rolloverWithoutSummary: false,
  unknownCacheLifetimeSeconds: 900,
  preflightFailure: "closed",
};

const CONFIG_FILE = "pi-compaction.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseConfig(raw: unknown, fallback: CompactionConfig): CompactionConfig {
  if (!isRecord(raw)) return fallback;
  const thresholdPercent =
    typeof raw.thresholdPercent === "number" &&
    Number.isFinite(raw.thresholdPercent) &&
    raw.thresholdPercent >= 30 &&
    raw.thresholdPercent < 99
      ? raw.thresholdPercent
      : fallback.thresholdPercent;
  const autoCompactTokens = nonNegativeInteger(raw.autoCompactTokens) ? raw.autoCompactTokens : fallback.autoCompactTokens;
  const minContextTokens = nonNegativeInteger(raw.minContextTokens) ? raw.minContextTokens : fallback.minContextTokens;
  const unknownCacheLifetimeSeconds = nonNegativeInteger(raw.unknownCacheLifetimeSeconds)
    ? raw.unknownCacheLifetimeSeconds
    : fallback.unknownCacheLifetimeSeconds;
  return {
    thresholdPercent,
    autoCompactTokens,
    minContextTokens,
    cacheRetention: raw.cacheRetention === "short" || raw.cacheRetention === "long" ? raw.cacheRetention : fallback.cacheRetention,
    compactBeforeExpiry: typeof raw.compactBeforeExpiry === "boolean" ? raw.compactBeforeExpiry : fallback.compactBeforeExpiry,
    rolloverWithoutSummary: typeof raw.rolloverWithoutSummary === "boolean" ? raw.rolloverWithoutSummary : fallback.rolloverWithoutSummary,
    unknownCacheLifetimeSeconds,
    preflightFailure:
      raw.preflightFailure === "open" || raw.preflightFailure === "closed" ? raw.preflightFailure : fallback.preflightFailure,
  };
}

export function loadConfig(fallback: CompactionConfig = DEFAULTS): CompactionConfig {
  const path = join(getAgentDir(), CONFIG_FILE);
  if (!existsSync(path)) return fallback;
  try {
    const text = readFileSync(path, "utf8");
    return parseConfig(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text), fallback);
  } catch {
    return fallback;
  }
}

export function triggerThresholdTokens(model: { contextWindow: number }, config: CompactionConfig): number | undefined {
  if (model.contextWindow <= 0) return undefined;
  const percentTokens = (model.contextWindow * config.thresholdPercent) / 100;
  const absoluteTokens = config.autoCompactTokens > 0 ? config.autoCompactTokens : Number.POSITIVE_INFINITY;
  return Math.min(percentTokens, absoluteTokens);
}
