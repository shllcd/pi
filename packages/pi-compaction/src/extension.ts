import { CompactionSummaryMessageComponent, keyHint, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, type Container } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { CONTEXT_REQUEST_EVENT, type ContextRequest, type ContextSnapshot } from "./api.ts";
import { CARD_TYPE, CompactionEngine } from "./engine.ts";
import { RECALL_DEFAULT_MAX_CHARS, RECALL_MAX_MAX_CHARS, RECALL_MIN_MAX_CHARS, recallHistory } from "./recall.ts";
import { comparison, describeTrace, traceDetails, type TraceRecord } from "./trace.ts";

const summaryTitleRemoved = Symbol("pi-compaction.summary-title-removed");

function removeCompactionSummaryTitle(): void {
  const prototype = CompactionSummaryMessageComponent.prototype as unknown as {
    updateDisplay(this: CompactionSummaryMessageComponent): void;
  } & Record<symbol, unknown>;
  if (prototype[summaryTitleRemoved]) return;
  const updateDisplay = Reflect.get(prototype, "updateDisplay") as (this: CompactionSummaryMessageComponent) => void;
  prototype.updateDisplay = function () {
    updateDisplay.call(this);
    const content = (this.children[0] as unknown as { child?: Container } | undefined)?.child;
    if (!content) return;
    const [heading, separator] = content.children;
    if ((heading as { text?: string } | undefined)?.text?.includes("compaction") && separator?.constructor.name === "Spacer") {
      content.children.splice(0, 2);
    }
  };
  prototype[summaryTitleRemoved] = true;
}

function readContextRequest(value: unknown): ContextRequest | undefined {
  if (typeof value !== "object" || value === null || !("kind" in value) || !("reply" in value)) return undefined;
  if (value.kind !== "snapshot" || typeof value.reply !== "function") return undefined;
  return { kind: "snapshot", reply: value.reply as (snapshot: ContextSnapshot) => void };
}

export default function compactionExtension(pi: ExtensionAPI): void {
  removeCompactionSummaryTitle();
  const engine = new CompactionEngine(pi);
  pi.registerTool({
    name: "recall",
    label: "Recall History",
    description:
      "Search omitted earlier session history for exact text or identifiers lost from active context after compaction. Read-only; returns bounded snippets with entry ids.",
    promptSnippet: "Search omitted earlier session history for facts lost to compaction",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "Exact text or identifier to find in omitted session messages." }),
      max_chars: Type.Optional(
        Type.Integer({
          minimum: RECALL_MIN_MAX_CHARS,
          maximum: RECALL_MAX_MAX_CHARS,
          description: `Maximum characters returned (default ${RECALL_DEFAULT_MAX_CHARS}).`,
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = recallHistory(ctx.sessionManager.getBranch(), params.query, params.max_chars);
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: {
          returnedMatches: result.returnedMatches,
          searchedEntries: result.searchedEntries,
          omittedEntries: result.omittedEntries,
        },
        isError: result.isError,
      };
    },
  });
  pi.events.on(CONTEXT_REQUEST_EVENT, (value) => {
    const request = readContextRequest(value);
    if (!request) return;
    request.reply(engine.snapshot());
  });

  pi.registerEntryRenderer<{ records: TraceRecord[] }>(CARD_TYPE, (entry, { expanded }, theme) => {
    const records = entry.data?.records;
    if (!records?.length) return undefined;
    const lines = [
      `${theme.fg("accent", "compaction")}${expanded ? "" : `  ${theme.fg("muted", "(")}${keyHint("app.tools.expand", "for details")}${theme.fg("muted", ")")}`}`,
    ];
    for (const record of records) {
      const line = describeTrace(record);
      const missed =
        record.event === "failed" ||
        (record.event === "compact" &&
          record.outcome !== "rollover" &&
          (record.outcome !== "cached" || record.response?.usage.cacheRead === 0));
      lines.push(missed ? theme.fg("warning", line) : line);
      const versus = record.event === "compact" ? comparison(record) : undefined;
      if (versus) {
        const text = `         ${versus.text}`;
        lines.push(versus.ratio <= 0.95 ? theme.fg("success", text) : versus.ratio >= 1.05 ? theme.fg("warning", text) : text);
      }
      if (expanded && record.event === "compact")
        lines.push(...traceDetails(record).map((detail) => theme.fg("dim", `         ${detail}`)));
    }
    if (expanded) lines.push(theme.fg("dim", `log: ${engine.tracePathLabel()}`));
    return new Text(lines.join("\n"), 1, 0);
  });

  pi.on("session_start", (_event, ctx) => {
    engine.onSessionStart(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    engine.onSessionShutdown(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    engine.onModelSelect(ctx);
  });
  pi.on("session_before_switch", () => {
    engine.onBeforeSwitchOrFork();
  });
  pi.on("session_before_fork", () => {
    engine.onBeforeSwitchOrFork();
  });
  pi.on("session_tree", (_event, ctx) => {
    engine.onTree(ctx);
  });
  pi.on("agent_start", (_event, ctx) => {
    engine.onAgentStart(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    engine.onAgentSettled(ctx);
  });
  pi.on("context_with_system", (event) => {
    engine.onContextWithSystem(event.messages);
  });
  pi.on("before_provider_request", (event, ctx) => engine.onBeforeProviderRequest(ctx, event.payload));
  pi.on("message_start", (event, ctx) => {
    engine.onMessageStart(event.message, ctx);
  });
  pi.on("tool_execution_start", (event) => {
    engine.onToolExecutionStart(event.toolCallId);
  });
  pi.on("tool_execution_end", (event) => {
    engine.onToolExecutionEnd(event.toolCallId);
  });
  pi.on("session_before_compact", (event, ctx) => engine.onSessionBeforeCompact(event, ctx));
  pi.on("session_compact", async (event, ctx) => {
    await engine.onSessionCompact(event, ctx);
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    await engine.onSessionCompactFailed(event, ctx);
  });
  pi.on("input", (event, ctx) => engine.handleInput(event, ctx));
  pi.on("turn_end", (event, ctx) => engine.handleTurnEnd(event, ctx));
  pi.on("tool_call", (_event, ctx) => {
    engine.handleToolCallStatus(ctx);
  });
}
