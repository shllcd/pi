import { createHash } from "node:crypto";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateCost, contentText, type Api, type AssistantMessage, type Model, type Usage } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  compact,
  convertToLlm,
  estimateTokens,
  getLastAssistantUsage,
  getLatestCompactionEntry,
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
  type InputEvent,
  type InputEventResult,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type SessionCompactEvent,
  type SessionCompactFailedEvent,
  type SessionEntry,
  type TurnEndEvent,
  type TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";

import { CONTEXT_SNAPSHOT_EVENT, type ContextPressure, type ContextSnapshot } from "./api.ts";
import { prepareBoundaryCompaction, type PreparedCompaction } from "./boundary.ts";
import { cacheState, hasExplicitPromptCache, isKimiOnMoonshot, type CacheState } from "./cache-state.ts";
import {
  checkpointSummary,
  estimateMessageListTokens,
  isPlainObject,
  keptStart,
  mergeFileOperations,
  messageArrayKey,
  piCompactionInput,
  summaryInstruction,
  summaryPayload,
  trailingMessages,
  withKimiLongCache,
  withSharedPrefixCache,
  type CachedPrefix,
  type Payload,
  type PrefixMismatch,
} from "./cached-request.ts";
import { loadConfig, triggerThresholdTokens, type CompactionConfig } from "./config.ts";
import {
  appendTrace,
  formatRemaining,
  formatTokens,
  TRACE_PATH_LABEL,
  type CompactTrace,
  type CompactionSource,
  type ResultTrace,
  type TraceEvent,
  type TraceRecord,
  type TraceUsage,
  type Trigger,
} from "./trace.ts";

const BRIDGE_API = "claude-bridge";
const FORK_REQUEST_HEADER = "x-claude-bridge-fork";
const EXPIRY_LEAD_MS = 20_000;
const WARNING_MS = 30_000;
const WINDOW_SAFETY_TOKENS = 4096;
const RETENTION_MARKER = "PI_COMPACTION_RETENTION";
const PREFIX_MISMATCH = "pi-compaction: request prefix differs from the cached request";
const ROLLOVER_SUMMARY =
  "Context rolled over without a model-generated summary. Earlier session messages remain on the session branch and can be searched with the recall tool.";
export const STATUS_KEY = "pi-compaction";
export const CARD_TYPE = "pi-compaction";

interface CapturedRequest {
  transcript: AgentMessage[];
  payload?: Payload;
  model: Model<Api>;
  at: number;
  generation: number;
  sessionId: string;
  leafId: string | null;
}

interface CachedPath {
  request: CapturedRequest;
  prefix?: CachedPrefix;
  trailing: AgentMessage[];
  cache: CacheState;
}

interface Operation {
  kind: "core" | "boundary";
  generation: number;
  sessionId: string;
  trigger: Trigger;
  source: CompactionSource;
}

interface Decision {
  record: CompactTrace & TraceRecord;
  generation: number;
  sessionId: string;
  trigger: Trigger;
  source: CompactionSource;
}

interface CoreInFlight {
  generation: number;
  sessionId: string;
  trigger: Trigger;
  source: CompactionSource;
  promise: Promise<Error | null>;
}

interface PendingCoreTrigger {
  trigger: Trigger;
  source: CompactionSource;
  generation: number;
  sessionId: string;
}

interface CompactionInvocation {
  kind: "core" | "boundary";
  trigger: Trigger;
  source: CompactionSource;
  branchEntries: SessionEntry[];
  preparation: PreparedCompaction;
  customInstructions?: string;
  signal?: AbortSignal;
  ctx: ExtensionContext;
  model: Model<Api>;
  generation: number;
  sessionId: string;
  allowCached: boolean;
  cancelOnCachedFallback: boolean;
}

interface CompactionOutcome {
  status: "completed" | "cancelled";
  outcome: "cached" | "rollover" | "fallback" | "cancelled";
  compaction?: CompactionResult;
  compactTrace?: CompactTrace & TraceRecord;
}

function traceUsage(usage: Usage): TraceUsage {
  return { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, cost: usage.cost.total };
}

function modelKey(model: Model<Api> | undefined): string | undefined {
  return model ? `${model.provider}/${model.id}` : undefined;
}

function isOpenAiResponses(model: Model<Api>): boolean {
  return model.provider === "openai" && model.api === "openai-responses";
}

function sameModel(a: Model<Api> | undefined, b: Model<Api> | undefined): boolean {
  return a !== undefined && b !== undefined && a.provider === b.provider && a.id === b.id && a.api === b.api && a.baseUrl === b.baseUrl;
}

function isSoftCompactionError(error: Error): boolean {
  return error.message.includes("Nothing to compact") || error.message.includes("Already compacted");
}

function safeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export class CompactionEngine {
  private config: CompactionConfig = loadConfig();
  private generation = 0;
  private sessionId: string | undefined;
  private captured: CapturedRequest | undefined;
  private pendingTranscript: AgentMessage[] | undefined;
  private thresholdLatch = false;
  private active: Operation | undefined;
  private coreInFlight: CoreInFlight | undefined;
  private pendingCoreTrigger: PendingCoreTrigger | undefined;
  private decision: Decision | undefined;
  private activeTools = new Set<string>();
  private traceError: string | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private pressure: ContextPressure = undefined;
  private cacheText: string | undefined;
  private renderedStatus: string | undefined;

  constructor(private readonly pi: ExtensionAPI) {}

  refreshConfig(): CompactionConfig {
    this.config = loadConfig(this.config);
    return this.config;
  }

  private currentSessionId(ctx: ExtensionContext): string {
    return ctx.sessionManager.getSessionId();
  }

  private isCurrent(generation: number, sessionId: string): boolean {
    return this.generation === generation && this.sessionId === sessionId;
  }

  private resetState(ctx: ExtensionContext): void {
    this.generation++;
    this.sessionId = this.currentSessionId(ctx);
    this.captured = undefined;
    this.pendingTranscript = undefined;
    this.thresholdLatch = false;
    this.active = undefined;
    this.coreInFlight = undefined;
    this.pendingCoreTrigger = undefined;
    this.decision = undefined;
    this.activeTools = new Set();
    this.setPressure(undefined);
    this.cacheText = undefined;
    this.renderedStatus = undefined;
  }

  onSessionStart(ctx: ExtensionContext): void {
    this.stopTimer(ctx);
    this.resetState(ctx);
    this.refreshConfig();
    this.applyRetention(ctx.hasUI);
    this.startTimer(ctx);
  }

  onSessionShutdown(ctx?: ExtensionContext): void {
    if (ctx) this.stopTimer(ctx);
    else this.stopTimerWithoutCtx();
    this.generation++;
    this.captured = undefined;
    this.pendingTranscript = undefined;
    this.thresholdLatch = false;
    this.active = undefined;
    this.coreInFlight = undefined;
    this.pendingCoreTrigger = undefined;
    this.decision = undefined;
    this.activeTools = new Set();
    this.setPressure(undefined);
  }

  onModelSelect(ctx: ExtensionContext): void {
    this.stopTimer(ctx);
    this.generation++;
    this.sessionId = this.currentSessionId(ctx);
    this.captured = undefined;
    this.pendingTranscript = undefined;
    this.thresholdLatch = false;
    this.active = undefined;
    this.pendingCoreTrigger = undefined;
    this.decision = undefined;
    this.setPressure(undefined);
    this.cacheText = undefined;
    this.renderedStatus = undefined;
    this.startTimer(ctx);
  }

  onTree(ctx: ExtensionContext): void {
    this.onModelSelect(ctx);
  }

  onBeforeSwitchOrFork(): void {
    this.generation++;
    this.captured = undefined;
    this.pendingTranscript = undefined;
    this.thresholdLatch = false;
    this.pendingCoreTrigger = undefined;
    this.decision = undefined;
  }

  onAgentStart(ctx: ExtensionContext): void {
    this.stopTimer(ctx);
  }

  onAgentSettled(ctx: ExtensionContext): void {
    this.startTimer(ctx);
  }

  onToolExecutionStart(toolCallId: string): void {
    this.activeTools.add(toolCallId);
  }

  onToolExecutionEnd(toolCallId: string): void {
    this.activeTools.delete(toolCallId);
  }

  private applyRetention(interactive: boolean): void {
    const current = process.env.PI_CACHE_RETENTION;
    const marker = process.env[RETENTION_MARKER];
    if (current !== undefined && marker !== current) return;
    const owned = current !== undefined && marker === current;
    if (this.config.cacheRetention === "long" && interactive) {
      process.env.PI_CACHE_RETENTION = "long";
      process.env[RETENTION_MARKER] = "long";
    } else if (interactive || !owned) {
      delete process.env.PI_CACHE_RETENTION;
      delete process.env[RETENTION_MARKER];
    }
  }

  private windowSafetyTokens(contextWindow: number): number {
    return Math.min(WINDOW_SAFETY_TOKENS, Math.max(0, Math.floor(contextWindow * 0.05)));
  }

  private sharedPrefixKey(model: Model<Api>, cwd: string): string | undefined {
    if (!hasExplicitPromptCache(model) || process.env.PI_CACHE_RETENTION !== "long") return undefined;
    return `pi-${createHash("sha256").update(cwd).digest("hex").slice(0, 40)}`;
  }

  onContextWithSystem(messages: AgentMessage[]): void {
    this.pendingTranscript = [...messages];
  }

  onBeforeProviderRequest(ctx: ExtensionContext, eventPayload: unknown): unknown {
    const transcript = this.pendingTranscript;
    this.pendingTranscript = undefined;
    if (!ctx.model || !isPlainObject(eventPayload)) return undefined;
    const sharedKey = this.sharedPrefixKey(ctx.model, ctx.cwd);
    let payload = sharedKey ? withSharedPrefixCache(eventPayload, sharedKey) : eventPayload;
    if (isKimiOnMoonshot(ctx.model)) payload = withKimiLongCache(payload);
    if (transcript && isPlainObject(payload)) {
      this.captured = {
        transcript,
        payload,
        model: ctx.model,
        at: Date.now(),
        generation: this.generation,
        sessionId: this.currentSessionId(ctx),
        leafId: ctx.sessionManager.getLeafId(),
      };
    }
    return payload === eventPayload ? undefined : payload;
  }

  onMessageStart(message: AgentMessage, ctx: ExtensionContext): void {
    const transcript = this.pendingTranscript;
    this.pendingTranscript = undefined;
    if (transcript && message.role === "assistant" && ctx.model?.api === BRIDGE_API) {
      this.captured = {
        transcript,
        model: ctx.model,
        at: Date.now(),
        generation: this.generation,
        sessionId: this.currentSessionId(ctx),
        leafId: ctx.sessionManager.getLeafId(),
      };
    }
  }

  private trace<E extends TraceEvent>(ctx: ExtensionContext, event: E): TraceRecord {
    const session = this.sessionId ?? this.currentSessionId(ctx);
    const record = { ...event, at: new Date().toISOString(), session } as TraceRecord;
    try {
      appendTrace(record);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (ctx.hasUI && message !== this.traceError) {
        this.safeNotify(ctx, `pi-compaction could not write ${TRACE_PATH_LABEL}: ${message}`, "warning");
      }
      this.traceError = message;
    }
    return record;
  }

  private safeNotify(ctx: ExtensionContext, message: string, kind: "info" | "warning" | "error"): void {
    try {
      if (ctx.hasUI) ctx.ui.notify(message, kind);
    } catch {}
  }

  private renderStatus(ctx: ExtensionContext, generation = this.generation, sessionId = this.sessionId): void {
    if (generation !== this.generation || sessionId !== this.sessionId) return;
    const next = this.cacheText;
    if (next === this.renderedStatus) return;
    this.renderedStatus = next;
    try {
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, next);
    } catch {}
  }

  snapshot(): ContextSnapshot {
    return { pressure: this.pressure };
  }

  private setPressure(kind: ContextPressure): void {
    if (this.pressure === kind) return;
    this.pressure = kind;
    this.pi.events.emit(CONTEXT_SNAPSHOT_EVENT, this.snapshot());
  }

  private clearPressure(): void {
    this.setPressure(undefined);
  }

  private validUsage(ctx: ExtensionContext): { tokens: number; contextWindow: number } | undefined {
    try {
      const usage = ctx.getContextUsage();
      if (!usage || usage.tokens == null || !Number.isFinite(usage.tokens) || usage.contextWindow <= 0) return undefined;
      return { tokens: usage.tokens, contextWindow: usage.contextWindow };
    } catch {
      return undefined;
    }
  }

  private currentActive(): Operation | undefined {
    const active = this.active;
    if (!active) return undefined;
    if (!this.isCurrent(active.generation, active.sessionId)) return undefined;
    return active;
  }

  private currentCoreInFlight(): CoreInFlight | undefined {
    const inFlight = this.coreInFlight;
    if (!inFlight) return undefined;
    if (!this.isCurrent(inFlight.generation, inFlight.sessionId)) return undefined;
    return inFlight;
  }

  private resetLatchIfBelow(tokens: number, contextWindow: number): void {
    const threshold = triggerThresholdTokens({ contextWindow }, this.config);
    if (threshold !== undefined && tokens < threshold) this.thresholdLatch = false;
  }

  private checkCachedPath(entries: SessionEntry[], model: Model<Api> | undefined): CachedPath | { reason: string } {
    const request = this.captured;
    if (!request) return { reason: "no request since the session started or compacted, or since the model or branch changed" };
    if (request.generation !== this.generation || request.sessionId !== this.sessionId) {
      return { reason: "the session changed since the last request" };
    }
    if (!model) return { reason: "no model is selected" };
    if (!sameModel(model, request.model)) return { reason: "the model changed since the last request" };
    let prefix: CachedPrefix | undefined;
    if (request.payload) {
      const key = messageArrayKey(request.payload);
      if (!key) return { reason: `${request.model.api} requests are not supported` };
      prefix = { payload: request.payload, key };
    } else if (request.model.api !== BRIDGE_API) {
      return { reason: "the provider request payload was not captured" };
    }
    const trailing = trailingMessages(entries, request.transcript);
    if ("reason" in trailing) return { reason: `the conversation changed since the last request: ${trailing.reason}` };
    const cache = cacheState(request.model, entries, {
      unknownCacheLifetimeSeconds: this.config.unknownCacheLifetimeSeconds,
    });
    if (!cache.usable) return { reason: cache.unusableReason ?? "the last request did not use the prompt cache" };
    return { request, prefix, trailing: trailing.messages, cache };
  }

  private estimatePromptTokens(prefixTokens: number, trailing: readonly AgentMessage[], instruction: AgentMessage): number {
    return prefixTokens + estimateMessageListTokens(trailing) + estimateTokens(instruction);
  }

  private summaryHeadroom(
    model: Model<Api>,
    prefixTokens: number,
    trailing: readonly AgentMessage[],
    instruction: AgentMessage,
    reserveTokens: number,
  ): { estimatedInput: number; maxTokens: number } | undefined {
    if (model.contextWindow <= 0) return undefined;
    const estimatedInput = this.estimatePromptTokens(prefixTokens, trailing, instruction);
    const margin = Math.max(this.windowSafetyTokens(model.contextWindow), Math.ceil(estimatedInput * 0.15));
    const available = model.contextWindow - estimatedInput - margin;
    if (available < 1) return undefined;
    const modelLimit = model.maxTokens > 0 ? model.maxTokens : available;
    const summaryLimit = reserveTokens > 0 ? Math.floor(0.8 * reserveTokens) : modelLimit;
    return { estimatedInput, maxTokens: Math.max(1, Math.min(modelLimit, available, summaryLimit)) };
  }

  private lastPromptTokens(entries: SessionEntry[]): number | undefined {
    const usage = getLastAssistantUsage(entries);
    if (!usage) return undefined;
    return usage.input + usage.cacheRead + usage.cacheWrite;
  }

  private async runPiCompaction(
    preparation: PreparedCompaction,
    invocation: CompactionInvocation,
    ctx: ExtensionContext,
  ): Promise<CompactionResult> {
    const previous = getLatestCompactionEntry(invocation.branchEntries)?.details;
    const merged: PreparedCompaction = {
      ...preparation,
      fileOps: mergeFileOperations(preparation.fileOps, previous),
    };
    let retry:
      | {
          enabled?: boolean;
          maxRetries?: number;
          baseDelayMs?: number;
          maxAgentDelayMs?: number;
        }
      | undefined;
    try {
      const raw = this.pi.getSettings().retry;
      if (raw) {
        retry = {
          enabled: raw.enabled ?? true,
          maxRetries: raw.maxRetries ?? 3,
          baseDelayMs: raw.baseDelayMs ?? 2000,
          ...(raw.maxAgentDelayMs !== undefined ? { maxAgentDelayMs: raw.maxAgentDelayMs } : {}),
        };
      }
    } catch {}
    let thinkingLevel = ctx.thinkingLevel;
    if (thinkingLevel === undefined) {
      try {
        thinkingLevel = this.pi.getThinkingLevel();
      } catch {}
    }
    const streamFn = (
      model: Model<Api>,
      context: Parameters<typeof ctx.modelRegistry.streamSimple>[1],
      options?: Parameters<typeof ctx.modelRegistry.streamSimple>[2],
    ) => ctx.modelRegistry.streamSimple(model, context, options);
    return compact(
      merged,
      invocation.model,
      undefined,
      undefined,
      invocation.customInstructions,
      invocation.signal,
      thinkingLevel,
      streamFn as Parameters<typeof compact>[7],
      undefined,
      retry as Parameters<typeof compact>[9],
    );
  }

  private async executeCompaction(invocation: CompactionInvocation): Promise<CompactionOutcome> {
    const { ctx, model, trigger, source, branchEntries, preparation, kind, generation, sessionId } = invocation;
    const record: CompactTrace = {
      event: "compact",
      trigger,
      source,
      model: modelKey(model) ?? "none",
      outcome: "cached",
      tokensBefore: preparation.tokensBefore,
      cwd: ctx.cwd,
      sessionFile: ctx.sessionManager.getSessionFile(),
    };
    const traceCompact = (): CompactTrace & TraceRecord => {
      const traced = this.trace(ctx, record) as CompactTrace & TraceRecord;
      if (kind === "core") {
        this.decision = { record: traced, generation, sessionId, trigger, source };
      }
      return traced;
    };
    const fallback = async (reason: string, mismatch?: PrefixMismatch): Promise<CompactionOutcome> => {
      record.reason = reason;
      if (mismatch?.captured !== undefined) record.mismatch = { captured: mismatch.captured, rebuilt: mismatch.rebuilt };
      if (invocation.cancelOnCachedFallback) {
        record.outcome = "cancelled";
        const traced = traceCompact();
        return { status: "cancelled", outcome: "cancelled", compactTrace: traced };
      }
      record.outcome = "fallback";
      const traced = traceCompact();
      if (kind === "core") {
        const previous = getLatestCompactionEntry(branchEntries)?.details;
        preparation.fileOps = mergeFileOperations(preparation.fileOps, previous);
        return { status: "completed", outcome: "fallback", compactTrace: traced };
      }
      const compaction = await this.runPiCompaction(preparation, invocation, ctx);
      if (!this.isCurrent(generation, sessionId) || invocation.signal?.aborted) {
        return { status: "cancelled", outcome: "cancelled", compactTrace: traced };
      }
      return { status: "completed", outcome: "fallback", compaction, compactTrace: traced };
    };

    if (this.config.rolloverWithoutSummary) {
      const previous = getLatestCompactionEntry(branchEntries)?.details;
      const checkpoint = checkpointSummary(ROLLOVER_SUMMARY, preparation.fileOps, previous);
      record.outcome = "rollover";
      const traced = traceCompact();
      return {
        status: "completed",
        outcome: "rollover",
        compactTrace: traced,
        compaction: {
          summary: checkpoint.summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
        },
      };
    }
    if (!invocation.allowCached) {
      return fallback(
        trigger === "overflow" ? "the last request overflowed the context window" : "the cached path is disabled for this trigger",
      );
    }
    const check = this.checkCachedPath(branchEntries, model);
    if ("reason" in check) return fallback(check.reason);
    const { request, prefix, trailing, cache } = check;
    const lastUsage = getLastAssistantUsage(branchEntries);
    record.lastRequest = {
      secondsAgo: Math.round((Date.now() - request.at) / 1000),
      messages: request.transcript.length,
      promptTokens: lastUsage && lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
      newMessages: trailing.length,
    };
    record.cache = {
      lifetimeSeconds: cache.lifetime ? cache.lifetime.ms / 1000 : undefined,
      source: cache.lifetime?.source,
      expiresInSeconds: cache.expiresAt === undefined ? undefined : Math.round((cache.expiresAt - Date.now()) / 1000),
      usable: cache.usable,
      unusableReason: cache.unusableReason,
      evidenceSecondsAgo: cache.refreshedAt === undefined ? undefined : Math.round((Date.now() - cache.refreshedAt) / 1000),
    };
    const conversation = [...request.transcript, ...trailing];
    const kept = keptStart(branchEntries, preparation.firstKeptEntryId, conversation);
    if (!kept) return fallback("no kept message in the request has text to mark where the summary ends");
    const instruction: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: summaryInstruction(kept, invocation.customInstructions) }],
      timestamp: Date.now(),
    };
    const prefixTokens = this.lastPromptTokens(branchEntries) ?? estimateMessageListTokens(request.transcript);
    const headroom = this.summaryHeadroom(model, prefixTokens, trailing, instruction, preparation.settings.reserveTokens);
    if (!headroom) return fallback("the summary request would exceed the model context window");
    let mismatch: PrefixMismatch | undefined;
    let thinkingLevel = ctx.thinkingLevel;
    if (thinkingLevel === undefined) {
      try {
        thinkingLevel = this.pi.getThinkingLevel();
      } catch {
        thinkingLevel = "off";
      }
    }
    const controller = new AbortController();
    const signal = invocation.signal ? AbortSignal.any([invocation.signal, controller.signal]) : controller.signal;
    const disableTools = prefix !== undefined && isOpenAiResponses(request.model);
    const cacheNeutral = new Set(disableTools ? ["tool_choice"] : []);
    const sharedKey = prefix ? this.sharedPrefixKey(request.model, ctx.cwd) : undefined;
    const requestInfo = {
      thinking: thinkingLevel,
      bridgeFork: prefix === undefined,
      toolChoiceNone: disableTools,
      sharedPrefix: false,
      maxTokens: headroom.maxTokens,
      estimatedInput: headroom.estimatedInput,
    };
    record.request = requestInfo;
    const sent = [...conversation, instruction];
    const started = Date.now();
    let response: AssistantMessage;
    try {
      response = await ctx.modelRegistry
        .streamSimple(
          request.model,
          { messages: convertToLlm(sent) },
          {
            reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
            maxTokens: headroom.maxTokens,
            sessionId: ctx.sessionManager.getSessionId(),
            signal,
            ...(disableTools ? { toolChoice: "none" as const } : {}),
            ...(prefix
              ? {
                  onPayload: (params: unknown) => {
                    const built = summaryPayload(params, prefix, sharedKey, cacheNeutral);
                    requestInfo.sharedPrefix = built.sharedPrefix;
                    if ("reason" in built) {
                      mismatch = built;
                      throw new Error(PREFIX_MISMATCH);
                    }
                    return built.payload;
                  },
                }
              : { headers: { [FORK_REQUEST_HEADER]: "1" }, cacheRetention: "none" as const }),
          },
        )
        .result();
    } catch (error) {
      if (this.isStaleOrAborted(generation, sessionId, invocation.signal, controller.signal)) {
        record.outcome = "cancelled";
        record.reason = "the compaction was aborted";
        return { status: "cancelled", outcome: "cancelled", compactTrace: traceCompact() };
      }
      if (mismatch) return fallback(mismatch.reason, mismatch);
      return fallback(`the summary request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.stopReason === "toolUse") controller.abort();
    const summary = contentText(response.content).trim();
    record.response = {
      stopReason: response.stopReason,
      seconds: (Date.now() - started) / 1000,
      usage: traceUsage(response.usage),
      summaryChars: summary.length,
      error: mismatch ? undefined : response.errorMessage,
    };
    if (response.stopReason === "aborted") {
      record.outcome = "cancelled";
      record.reason = "the compaction was aborted";
      return { status: "cancelled", outcome: "cancelled", compactTrace: traceCompact() };
    }
    if (mismatch) return fallback(mismatch.reason, mismatch);
    if (response.stopReason === "error") return fallback(response.errorMessage ?? "the summary request failed");
    if (response.stopReason === "length") return fallback("the summary hit the output limit");
    if (response.stopReason === "toolUse") return fallback("the model called a tool instead of writing the summary");
    if (!summary) return fallback("the model returned no summary text");
    if (!this.isCurrent(generation, sessionId)) {
      return { status: "cancelled", outcome: "cancelled" };
    }
    const checkpoint = checkpointSummary(summary, preparation.fileOps, getLatestCompactionEntry(branchEntries)?.details);
    const promptTokens = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
    if (promptTokens > 0) {
      const piInput = piCompactionInput(preparation, sent, promptTokens);
      const piUsage: Usage = {
        ...response.usage,
        input: piInput,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        cost: { ...response.usage.cost },
      };
      record.piEstimate = { input: piInput, cost: calculateCost(request.model, piUsage).total };
    }
    record.cutoff = { firstKeptEntryId: preparation.firstKeptEntryId, keptMessages: kept.count };
    record.outcome = "cached";
    const traced = traceCompact();
    return {
      status: "completed",
      outcome: "cached",
      compactTrace: traced,
      compaction: {
        summary: checkpoint.summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
        details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
      },
    };
  }

  private isStaleOrAborted(generation: number, sessionId: string, outerSignal?: AbortSignal, controllerSignal?: AbortSignal): boolean {
    return !this.isCurrent(generation, sessionId) || outerSignal?.aborted === true || controllerSignal?.aborted === true;
  }

  async onSessionBeforeCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<SessionBeforeCompactResult | undefined> {
    this.refreshConfig();
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    const pending = this.pendingCoreTrigger;
    let trigger: Trigger;
    let source: CompactionSource;
    if (pending && pending.generation === generation && pending.sessionId === sessionId) {
      trigger = pending.trigger;
      source = pending.source;
      this.pendingCoreTrigger = undefined;
    } else if (event.reason === "manual") {
      trigger = "manual";
      source = "core";
    } else if (event.reason === "threshold") {
      trigger = "threshold";
      source = "core";
    } else {
      trigger = "overflow";
      source = "core";
    }
    if (trigger === "threshold" || trigger === "preflight" || trigger === "between-tools") {
      this.thresholdLatch = true;
    }
    const latchTrigger = trigger === "threshold" || trigger === "preflight" || trigger === "between-tools";
    if (this.currentActive()) {
      const record: CompactTrace = {
        event: "compact",
        trigger,
        source,
        model: modelKey(ctx.model) ?? "none",
        outcome: "cancelled",
        reason: "another compaction is already in progress",
        tokensBefore: event.preparation.tokensBefore,
        cwd: ctx.cwd,
        sessionFile: ctx.sessionManager.getSessionFile(),
      };
      const traced = this.trace(ctx, record) as CompactTrace & TraceRecord;
      this.decision = { record: traced, generation, sessionId, trigger, source };
      return { cancel: true };
    }
    const operation: Operation = { kind: "core", generation, sessionId, trigger, source };
    this.active = operation;
    try {
      const model = ctx.model;
      if (!model) throw new Error("No model selected");
      const result = await this.executeCompaction({
        kind: "core",
        trigger,
        source,
        branchEntries: event.branchEntries,
        preparation: event.preparation,
        customInstructions: event.customInstructions,
        signal: event.signal,
        ctx,
        model,
        generation,
        sessionId,
        allowCached: trigger !== "overflow",
        cancelOnCachedFallback: trigger === "expiry",
      });
      if (!this.isCurrent(generation, sessionId)) return { cancel: true };
      if (result.status === "cancelled") {
        if (latchTrigger) this.thresholdLatch = false;
        return { cancel: true };
      }
      if (result.outcome === "fallback" && !result.compaction) return undefined;
      if (!result.compaction) {
        if (latchTrigger) this.thresholdLatch = false;
        return { cancel: true };
      }
      return { compaction: result.compaction };
    } finally {
      if (this.active === operation) this.active = undefined;
    }
  }

  async onSessionCompact(event: SessionCompactEvent, ctx: ExtensionContext): Promise<void> {
    this.stopTimer(ctx);
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    const decision = this.decision;
    this.decision = undefined;
    this.captured = undefined;
    this.pendingTranscript = undefined;
    if (!decision || decision.generation !== generation || decision.sessionId !== sessionId) return;
    const entry = event.compactionEntry;
    const resultRecord: ResultTrace = {
      event: "result",
      trigger: decision.trigger,
      by: decision.record.outcome === "cached" || decision.record.outcome === "rollover" ? "extension" : "pi",
      entryId: entry.id,
      tokensBefore: entry.tokensBefore,
      usage: entry.usage ? traceUsage(entry.usage) : undefined,
      summaryChars: entry.summary.length,
    };
    const traced = this.trace(ctx, resultRecord);
    const records = [decision.record, traced];
    const cardGeneration = generation;
    const cardSession = sessionId;
    setTimeout(() => {
      if (!this.isCurrent(cardGeneration, cardSession)) return;
      try {
        this.pi.appendEntry<{ records: TraceRecord[] }>(CARD_TYPE, { records });
      } catch {}
    }, 0);
    this.clearPressure();
  }

  async onSessionCompactFailed(event: SessionCompactFailedEvent, ctx: ExtensionContext): Promise<void> {
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    const decision = this.decision;
    this.decision = undefined;
    if (decision && (decision.generation !== generation || decision.sessionId !== sessionId)) return;
    const pending = this.pendingCoreTrigger;
    const pendingMatches = pending && pending.generation === generation && pending.sessionId === sessionId;
    const trigger =
      decision?.trigger ??
      (pendingMatches ? pending.trigger : event.reason === "manual" ? "manual" : event.reason === "threshold" ? "threshold" : "overflow");
    if (pendingMatches) this.pendingCoreTrigger = undefined;
    if ((trigger === "threshold" || trigger === "preflight" || trigger === "between-tools") && !this.currentActive()) {
      this.thresholdLatch = false;
    }
    const failed = this.trace(ctx, {
      event: "failed",
      trigger,
      aborted: event.aborted,
      error: event.errorMessage,
    });
    if (decision) {
      const records = [decision.record, failed];
      const cardGeneration = generation;
      const cardSession = sessionId;
      setTimeout(() => {
        if (!this.isCurrent(cardGeneration, cardSession)) return;
        try {
          this.pi.appendEntry<{ records: TraceRecord[] }>(CARD_TYPE, { records });
        } catch {}
      }, 0);
    }
    this.captured = undefined;
    this.pendingTranscript = undefined;
  }

  private requestCoreCompaction(
    trigger: Trigger,
    source: CompactionSource,
    ctx: ExtensionContext,
    customInstructions?: string,
  ): Promise<Error | null> {
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    const existing = this.currentCoreInFlight();
    if (existing) return existing.promise;
    if (this.currentActive()) return Promise.resolve(new Error("Another compaction is already in progress"));
    const pending: PendingCoreTrigger = { trigger, source, generation, sessionId };
    this.pendingCoreTrigger = pending;
    let resolvePromise!: (error: Error | null) => void;
    const promise = new Promise<Error | null>((resolve) => {
      resolvePromise = resolve;
    });
    const entry: CoreInFlight = { generation, sessionId, trigger, source, promise };
    const settle = (error: Error | null) => {
      if (this.coreInFlight === entry) this.coreInFlight = undefined;
      if (this.pendingCoreTrigger === pending) this.pendingCoreTrigger = undefined;
      resolvePromise(error);
    };
    this.coreInFlight = entry;
    try {
      ctx.compact({
        customInstructions,
        onComplete: () => settle(null),
        onError: (error) => settle(error instanceof Error ? error : new Error(String(error))),
      });
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  private async handlePreflightError(
    ctx: ExtensionContext,
    error: Error,
    exceedsWindow: boolean,
    generation: number,
    sessionId: string,
  ): Promise<InputEventResult> {
    if (!this.isCurrent(generation, sessionId)) return { action: "continue" };
    this.thresholdLatch = false;
    if (isSoftCompactionError(error)) {
      this.safeNotify(
        ctx,
        `Auto-compact skipped: ${error.message}. ${exceedsWindow ? "Prompt not sent." : "Sending prompt anyway."}`,
        "warning",
      );
      return exceedsWindow ? { action: "handled" } : { action: "continue" };
    }
    if (this.config.preflightFailure === "closed" || exceedsWindow) {
      this.safeNotify(ctx, `Auto-compact failed: ${error.message}. Prompt not sent — resubmit when ready.`, "error");
      this.setPressure("error");
      return { action: "handled" };
    }
    this.safeNotify(ctx, `Auto-compact failed: ${error.message}. Continuing without compaction.`, "warning");
    return { action: "continue" };
  }

  async handleInput(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
    if (event.streamingBehavior !== undefined) return { action: "continue" };
    this.refreshConfig();
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return { action: "continue" };
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    const inFlight = this.currentCoreInFlight();
    if (inFlight) {
      const error = await inFlight.promise;
      if (!this.isCurrent(generation, sessionId)) return { action: "continue" };
      if (error) {
        const usage = this.validUsage(ctx);
        const threshold = usage ? triggerThresholdTokens({ contextWindow: usage.contextWindow }, this.config) : undefined;
        const content =
          event.images && event.images.length > 0 ? [{ type: "text" as const, text: event.text }, ...event.images] : event.text;
        const projected = usage ? usage.tokens + estimateTokens({ role: "user", content, timestamp: Date.now() }) : 0;
        const exceedsWindow = usage ? projected > usage.contextWindow - this.windowSafetyTokens(usage.contextWindow) : false;
        if (threshold === undefined || usage === undefined) return { action: "continue" };
        return this.handlePreflightError(ctx, error, exceedsWindow, generation, sessionId);
      }
      const usage = this.validUsage(ctx);
      if (!usage) return { action: "continue" };
      const content = event.images && event.images.length > 0 ? [{ type: "text" as const, text: event.text }, ...event.images] : event.text;
      const projected = usage.tokens + estimateTokens({ role: "user", content, timestamp: Date.now() });
      if (projected > usage.contextWindow - this.windowSafetyTokens(usage.contextWindow)) {
        this.safeNotify(
          ctx,
          `Auto-compact completed, but this prompt would exceed the context window (${formatTokens(projected)} > ${formatTokens(usage.contextWindow)}). Prompt not sent.`,
          "error",
        );
        return { action: "handled" };
      }
      this.thresholdLatch = true;
      return { action: "continue" };
    }
    const usage = this.validUsage(ctx);
    if (!usage) return { action: "continue" };
    const threshold = triggerThresholdTokens({ contextWindow: usage.contextWindow }, this.config);
    if (threshold === undefined) return { action: "continue" };
    this.resetLatchIfBelow(usage.tokens, usage.contextWindow);
    const content = event.images && event.images.length > 0 ? [{ type: "text" as const, text: event.text }, ...event.images] : event.text;
    const projected = usage.tokens + estimateTokens({ role: "user", content, timestamp: Date.now() });
    const exceedsWindow = projected > usage.contextWindow - this.windowSafetyTokens(usage.contextWindow);
    if (projected < threshold && !exceedsWindow) {
      this.clearPressure();
      return { action: "continue" };
    }
    if (this.thresholdLatch && !exceedsWindow) return { action: "continue" };
    if (this.thresholdLatch && exceedsWindow) {
      this.safeNotify(
        ctx,
        `Auto-compact already ran for this threshold crossing, but the prompt would exceed the context window (${formatTokens(projected)} > ${formatTokens(usage.contextWindow)}). Prompt not sent.`,
        "error",
      );
      return { action: "handled" };
    }
    if (this.currentActive()) return { action: "continue" };
    this.setPressure("warning");
    const error = await this.requestCoreCompaction("preflight", "preflight", ctx);
    if (!this.isCurrent(generation, sessionId)) return { action: "continue" };
    if (error) return this.handlePreflightError(ctx, error, exceedsWindow, generation, sessionId);
    this.thresholdLatch = true;
    const after = buildSessionProjection(ctx.sessionManager.getBranch());
    const afterTokens = estimateMessageListTokens(after.messages);
    const promptTokens = estimateTokens({ role: "user", content, timestamp: Date.now() });
    if (afterTokens + promptTokens > usage.contextWindow - this.windowSafetyTokens(usage.contextWindow)) {
      this.safeNotify(
        ctx,
        `Compaction left ${formatTokens(afterTokens)} tokens of context; the prompt would still exceed the model window. Prompt not sent.`,
        "error",
      );
      return { action: "handled" };
    }
    this.clearPressure();
    return { action: "continue" };
  }

  async handleTurnEnd(event: TurnEndEvent, ctx: ExtensionContext): Promise<TurnEndEventResult | undefined> {
    this.refreshConfig();
    const usage = this.validUsage(ctx);
    if (!usage) {
      this.clearPressure();
      return undefined;
    }
    const threshold = triggerThresholdTokens({ contextWindow: usage.contextWindow }, this.config);
    if (threshold === undefined) return undefined;
    this.resetLatchIfBelow(usage.tokens, usage.contextWindow);
    if (usage.tokens < threshold) {
      this.clearPressure();
      return undefined;
    }
    const outcome = event.outcome ?? "completed";
    const willContinue =
      (event.toolResults?.length ?? 0) > 0 ||
      (event.context?.pendingMessages?.length ?? 0) > 0 ||
      Boolean(event.continue) ||
      ctx.hasPendingMessages();
    if (event.entries?.some((entry) => entry.type === "compaction")) {
      this.clearPressure();
      return undefined;
    }
    if (outcome !== "completed" || !willContinue) {
      this.setPressure("warning");
      return undefined;
    }
    if (!ctx.model || !ctx.modelRegistry?.streamSimple || !event.context?.contextEntries) {
      this.setPressure("warning");
      return undefined;
    }
    if (this.activeTools.size > 0) {
      this.trace(ctx, {
        event: "trigger",
        trigger: "between-tools",
        source: "between-tools",
        action: "defer",
        reason: "a tool is still executing",
        tokens: usage.tokens,
        threshold,
      });
      return undefined;
    }
    if (this.thresholdLatch || this.currentActive() || this.currentCoreInFlight()) return undefined;
    const model = ctx.model;
    const compaction = this.pi.getSettings().compaction;
    const key = modelKey(model) ?? "";
    const reserveTokens = compaction?.modelOverrides?.[key]?.reserveTokens ?? compaction?.reserveTokens ?? 16384;
    const keepRecentTokens = safeInt(compaction?.modelOverrides?.[key]?.keepRecentTokens) ?? safeInt(compaction?.keepRecentTokens) ?? 20000;
    const isPersistedEntry = ctx.sessionManager?.getEntry ? (id: string) => ctx.sessionManager.getEntry(id) !== undefined : undefined;
    const preparation = prepareBoundaryCompaction(
      event.context.contextEntries,
      { enabled: true, reserveTokens, keepRecentTokens },
      usage.tokens,
      isPersistedEntry,
    );
    if (!preparation) {
      this.setPressure("warning");
      return undefined;
    }
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    let signal: AbortSignal | undefined;
    try {
      signal = ctx.signal;
    } catch {
      signal = undefined;
    }
    const operation: Operation = { kind: "boundary", generation, sessionId, trigger: "between-tools", source: "between-tools" };
    this.active = operation;
    this.thresholdLatch = true;
    this.setPressure("warning");
    try {
      const result = await this.executeCompaction({
        kind: "boundary",
        trigger: "between-tools",
        source: "between-tools",
        branchEntries: ctx.sessionManager.getBranch(),
        preparation,
        signal,
        ctx,
        model,
        generation,
        sessionId,
        allowCached: true,
        cancelOnCachedFallback: false,
      });
      if (!this.isCurrent(generation, sessionId) || signal?.aborted) {
        this.thresholdLatch = false;
        return undefined;
      }
      if (result.status === "cancelled" || !result.compaction || !result.compactTrace) {
        this.thresholdLatch = false;
        this.clearPressure();
        return undefined;
      }
      const resultRecord: ResultTrace = {
        event: "result",
        trigger: "between-tools",
        by: result.outcome === "cached" || result.outcome === "rollover" ? "extension" : "pi",
        tokensBefore: result.compaction.tokensBefore,
        usage: result.compaction.usage ? traceUsage(result.compaction.usage) : undefined,
        summaryChars: result.compaction.summary.length,
      };
      const tracedResult = this.trace(ctx, resultRecord);
      const records: TraceRecord[] = [result.compactTrace, tracedResult];
      const compactionDraft = {
        type: "compaction" as const,
        summary: result.compaction.summary,
        firstKeptEntryId: result.compaction.firstKeptEntryId,
        details: result.compaction.details,
        usage: result.compaction.usage,
      };
      const cardDraft = { type: "custom" as const, customType: CARD_TYPE, data: { records } };
      const entries = [...(event.entries ?? []), compactionDraft, cardDraft];
      const contextEntries = event.context?.contextEntries ?? [];
      const keptIndex = contextEntries.findIndex((entry) => entry.sourceEntry.id === result.compaction?.firstKeptEntryId);
      const systemTokens = (event.context?.contextMessages ?? [])
        .filter((message) => message.role === "system")
        .reduce((sum, message) => sum + estimateTokens(message), 0);
      const keptTokens =
        keptIndex >= 0
          ? contextEntries
              .slice(keptIndex)
              .flatMap((entry) => entry.messages)
              .reduce((sum, message) => sum + estimateTokens(message), 0)
          : 0;
      const afterTokens = systemTokens + Math.ceil(result.compaction.summary.length / 4) + keptTokens;
      this.clearPressure();
      if (afterTokens > usage.contextWindow - this.windowSafetyTokens(usage.contextWindow)) {
        this.setPressure("error");
        this.safeNotify(ctx, "Compaction left the context above the model window limit; pausing the run.", "error");
        return { entries, continue: false };
      }
      return { entries };
    } catch (error) {
      this.thresholdLatch = false;
      if (!this.isCurrent(generation, sessionId) || signal?.aborted) return undefined;
      const message = error instanceof Error ? error.message : String(error);
      this.setPressure("error");
      this.safeNotify(ctx, `Mid-run auto-compact failed: ${message}. Continuing without compaction.`, "warning");
      const projection = buildSessionProjection(ctx.sessionManager.getBranch());
      const afterTokens = estimateMessageListTokens(projection.messages);
      if (afterTokens > usage.contextWindow - this.windowSafetyTokens(usage.contextWindow)) {
        this.safeNotify(ctx, "Context is at the model window limit; pausing the run so the next request cannot cross it.", "error");
        return { continue: false };
      }
      return undefined;
    } finally {
      if (this.active === operation) this.active = undefined;
    }
  }

  handleToolCallStatus(ctx: ExtensionContext): void {
    this.refreshConfig();
    const usage = this.validUsage(ctx);
    if (!usage) {
      this.clearPressure();
      return;
    }
    const threshold = triggerThresholdTokens({ contextWindow: usage.contextWindow }, this.config);
    if (threshold === undefined) {
      this.clearPressure();
      return;
    }
    this.resetLatchIfBelow(usage.tokens, usage.contextWindow);
    if (usage.tokens < threshold) {
      this.clearPressure();
      return;
    }
    this.setPressure("warning");
  }

  private stopTimerWithoutCtx(): void {
    clearInterval(this.ticker);
    this.ticker = undefined;
    this.cacheText = undefined;
  }

  private stopTimer(ctx: ExtensionContext): void {
    this.stopTimerWithoutCtx();
    this.renderStatus(ctx);
  }

  private startTimer(ctx: ExtensionContext, compactAtExpiry = true): void {
    this.stopTimer(ctx);
    const generation = this.generation;
    const sessionId = this.sessionId ?? this.currentSessionId(ctx);
    const readExpiry = () => {
      try {
        if (!ctx.model) return undefined;
        return cacheState(ctx.model, ctx.sessionManager.getBranch(), {
          unknownCacheLifetimeSeconds: this.config.unknownCacheLifetimeSeconds,
        }).expiresAt;
      } catch {
        return undefined;
      }
    };
    const firstExpiry = readExpiry();
    if (firstExpiry === undefined) return;
    let expiresAt = firstExpiry;
    let ticks = 0;
    const attempted = !compactAtExpiry;
    let triedExpiry = attempted;
    const tick = () => {
      if (!this.isCurrent(generation, sessionId)) {
        this.stopTimerWithoutCtx();
        return;
      }
      if (++ticks % 15 === 0 || expiresAt - Date.now() <= EXPIRY_LEAD_MS) expiresAt = readExpiry() ?? expiresAt;
      const remaining = expiresAt - Date.now();
      const text = formatRemaining(remaining);
      const colored = remaining <= WARNING_MS ? ctx.ui.theme.fg(remaining > 0 ? "warning" : "dim", text) : text;
      this.cacheText = colored;
      this.renderStatus(ctx, generation, sessionId);
      if (remaining <= 0) {
        clearInterval(this.ticker);
        this.ticker = undefined;
      } else if (remaining <= EXPIRY_LEAD_MS && !triedExpiry) {
        triedExpiry = true;
        void this.compactBeforeExpiry(ctx, remaining, generation, sessionId);
      }
    };
    this.ticker = setInterval(tick, 1000);
    this.ticker.unref?.();
    tick();
  }

  private async compactBeforeExpiry(ctx: ExtensionContext, remainingMs: number, generation: number, sessionId: string): Promise<void> {
    this.refreshConfig();
    if (!this.config.compactBeforeExpiry) {
      this.trace(ctx, {
        event: "expiry",
        action: "skip",
        reason: "compactBeforeExpiry is off",
        secondsLeft: Math.ceil(remainingMs / 1000),
      });
      return;
    }
    const secondsLeft = Math.ceil(remainingMs / 1000);
    const contextTokens = this.validUsage(ctx)?.tokens;
    const skip = (reason: string) => {
      this.trace(ctx, { event: "expiry", action: "skip", reason, secondsLeft, contextTokens });
    };
    let compactionOn: boolean;
    try {
      compactionOn = this.pi.getSettings().compaction?.enabled !== false;
    } catch (error) {
      return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages");
    if (this.currentActive() || this.currentCoreInFlight()) return skip("another compaction is already in progress");
    if (contextTokens === undefined) return skip("the context size is unknown");
    if (contextTokens < this.config.minContextTokens) {
      return skip(
        `the context holds ${formatTokens(contextTokens)} tokens, under minContextTokens (${formatTokens(this.config.minContextTokens)})`,
      );
    }
    const check = ctx.model ? this.checkCachedPath(ctx.sessionManager.getBranch(), ctx.model) : { reason: "no model is selected" };
    if ("reason" in check) return skip(check.reason);
    this.trace(ctx, { event: "expiry", action: "compact", secondsLeft, contextTokens });
    this.stopTimer(ctx);
    this.safeNotify(
      ctx,
      `Prompt cache expires in ${secondsLeft}s with ${formatTokens(contextTokens)} tokens of context. Compacting now, while the cache is warm.`,
      "info",
    );
    const error = await this.requestCoreCompaction("expiry", "expiry", ctx);
    if (error && this.isCurrent(generation, sessionId) && ctx.isIdle()) this.startTimer(ctx, false);
  }

  tracePathLabel(): string {
    return TRACE_PATH_LABEL;
  }
}
