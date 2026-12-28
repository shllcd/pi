import type { Api, Model, OpenAICompletionsCompat, OpenAIResponsesCompat } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const REPORTED_TIER_SECONDS = { short: 300, long: 3600 } as const;
const OPENAI_MIN_LIFETIME_SECONDS = 1800;
const KIMI_TTL_SECONDS = { short: 300, long: 3600 } as const;

export function hasExplicitPromptCache(model: Model<Api>): boolean {
  return model.api === "openai-responses" && (model.compat as OpenAIResponsesCompat | undefined)?.supportsExplicitPromptCacheMode === true;
}

export function isKimiOnMoonshot(model: Model<Api>): boolean {
  return model.api === "openai-completions" && /^https:\/\/api\.moonshot\.(ai|cn)\//.test(model.baseUrl) && model.id.startsWith("kimi-k3");
}

export interface CacheState {
  lifetime?: { ms: number; source: string };
  cached: boolean;
  expiresAt?: number;
  replied: boolean;
  refreshedAt?: number;
  evidence?: { cacheRead: number; cacheWrite: number; timestamp: number };
  usable: boolean;
  unusableReason?: string;
}

export interface CacheStateOptions {
  now?: number;
  unknownCacheLifetimeSeconds?: number;
}

export function cacheState(model: Model<Api>, entries: SessionEntry[], options: CacheStateOptions = {}): CacheState {
  const now = options.now ?? Date.now();
  let refreshedAt: number | undefined;
  let reported: "short" | "long" | undefined;
  let replied = false;
  let evidence: CacheState["evidence"];
  for (const entry of entries) {
    if (entry.type === "compaction") {
      refreshedAt = reported = undefined;
      replied = false;
      evidence = undefined;
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      const { cacheRead, cacheWrite, cacheWrite1h } = entry.message.usage;
      if (cacheWrite > 0 && cacheWrite1h !== undefined) reported = cacheWrite1h > 0 ? "long" : "short";
      if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted") continue;
      replied = true;
      if (cacheRead + cacheWrite > 0) {
        refreshedAt = entry.message.timestamp;
        evidence = { cacheRead, cacheWrite, timestamp: entry.message.timestamp };
      } else {
        refreshedAt = undefined;
        evidence = undefined;
      }
    } else if (entry.type === "usage" && entry.kind === "cache_warm" && refreshedAt !== undefined) {
      refreshedAt = Math.max(refreshedAt, Date.parse(entry.timestamp));
    }
  }
  const declared = model.promptCache?.[reported ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short")];
  let lifetime: CacheState["lifetime"];
  if (declared !== undefined) lifetime = { ms: declared * 1000, source: "declared by the model" };
  else if (reported) lifetime = { ms: REPORTED_TIER_SECONDS[reported] * 1000, source: "reported by the provider" };
  else if (hasExplicitPromptCache(model)) lifetime = { ms: OPENAI_MIN_LIFETIME_SECONDS * 1000, source: "OpenAI's minimum" };
  else if (isKimiOnMoonshot(model)) {
    const long =
      process.env.PI_CACHE_RETENTION === "long" &&
      (model.compat as OpenAICompletionsCompat | undefined)?.supportsLongCacheRetention !== false;
    lifetime = { ms: KIMI_TTL_SECONDS[long ? "long" : "short"] * 1000, source: long ? "Kimi's 1-hour option" : "Kimi's default" };
  }
  const expiresAt = lifetime && refreshedAt !== undefined ? refreshedAt + lifetime.ms : undefined;
  const cached = refreshedAt !== undefined && evidence !== undefined;
  let usable = cached;
  let unusableReason: string | undefined;
  if (!cached) {
    unusableReason = replied
      ? "the last request did not use the prompt cache"
      : "no request since the session started or compacted, or since the model or branch changed";
  } else if (expiresAt !== undefined && now >= expiresAt) {
    usable = false;
    unusableReason = "the prompt cache has expired";
  } else if (
    expiresAt === undefined &&
    options.unknownCacheLifetimeSeconds !== undefined &&
    options.unknownCacheLifetimeSeconds >= 0 &&
    refreshedAt !== undefined &&
    now - refreshedAt > options.unknownCacheLifetimeSeconds * 1000
  ) {
    usable = false;
    unusableReason = "the prompt cache may have expired because no lifetime is declared";
  }
  return { lifetime, cached, expiresAt, replied, refreshedAt, evidence, usable, unusableReason };
}
