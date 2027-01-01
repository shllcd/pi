import {
  highlightCode,
  truncateToVisualLines,
  type AgentToolResult,
  type KeybindingHints,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, type Component, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";

import { stripResultHeader } from "./output.ts";
import { TOOL_NAME, ipythonParameters, type IpythonToolDetails, type NestedCall } from "./tool.ts";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 5;
const COLLAPSED_ARGS_CHARS = 80;

interface TimerState {
  startedAt?: number;
  endedAt?: number;
  interval?: ReturnType<typeof setInterval>;
}

class SourceHighlighter {
  private last?: { code: string; lang: string; theme: Theme; lines: readonly string[] };

  highlight(code: string, lang: string, theme: Theme): readonly string[] {
    const last = this.last;
    if (last && last.code === code && last.lang === lang && last.theme === theme) return last.lines;
    const lines = highlightCode(code, lang);
    this.last = { code, lang, theme, lines };
    return lines;
  }
}

export interface IpythonRenderState extends TimerState {
  scriptHighlighter?: SourceHighlighter;
}

interface PreviewOptions {
  text: string;
  maxVisualLines: number;
  keep: "start" | "end";
  formatHint: (hidden: number) => string;
}

class LinePreview implements Component {
  private cachedWidth?: number;
  private cachedLines?: readonly string[];

  constructor(private readonly options: PreviewOptions) {}

  render(width: number): readonly string[] {
    if (this.cachedLines === undefined || this.cachedWidth !== width) {
      const { text, maxVisualLines, keep, formatHint } = this.options;
      const preview = truncateToVisualLines(text, maxVisualLines, width, 0, keep);
      const lines = preview.visualLines;
      if (preview.skippedCount > 0) {
        const hint = truncateToWidth(formatHint(preview.skippedCount), width, "...");
        this.cachedLines = keep === "start" ? [...lines, hint] : [hint, ...lines];
      } else {
        this.cachedLines = lines;
      }
      this.cachedWidth = width;
    }
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

function replaceTabs(text: string): string {
  return text.replace(/\t/g, "   ");
}

function str(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return null;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatToolDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

function startToolTimer(context: { executionStarted: boolean; state: TimerState }): void {
  const state = context.state;
  if (context.executionStarted && state.startedAt === undefined) {
    state.startedAt = Date.now();
    state.endedAt = undefined;
  }
}

function toolTimerText(
  context: { state: TimerState; isError: boolean; durationMs: number | undefined; invalidate: () => void },
  isPartial: boolean,
): string | undefined {
  const state = context.state;
  if (state.startedAt !== undefined && isPartial && !state.interval) {
    state.interval = setInterval(() => context.invalidate(), 1000);
  }
  if (!isPartial || context.isError) {
    state.endedAt ??= Date.now();
    if (state.interval) {
      clearInterval(state.interval);
      state.interval = undefined;
    }
  }
  if (!isPartial && context.durationMs !== undefined) return `Took ${formatToolDuration(context.durationMs)}`;
  if (state.startedAt === undefined) return undefined;
  const endTime = state.endedAt ?? Date.now();
  return `${isPartial ? "Elapsed" : "Took"} ${formatToolDuration(endTime - state.startedAt)}`;
}

function expandHint(theme: Theme, hidden: number, noun: string, context: KeybindingHints): string {
  return `${theme.fg("muted", `... (${hidden} more ${noun},`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

function statusIcon(call: NestedCall, theme: Theme): string {
  switch (call.status) {
    case "running":
      return theme.fg("warning", "…");
    case "ok":
      return theme.fg("success", "✓");
    case "error":
      return theme.fg("error", "✗");
    case "cancelled":
      return theme.fg("muted", "⊘");
  }
}

function formatCall(call: NestedCall, theme: Theme, expanded: boolean): string {
  const args = !expanded && call.args.length > COLLAPSED_ARGS_CHARS ? `${call.args.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : call.args;
  const duration = formatDuration(call.durationMs);
  let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", call.name)}`;
  if (args) line += ` ${theme.fg("muted", args)}`;
  if (duration) line += ` ${theme.fg("dim", duration)}`;
  if (expanded && call.error) line += `\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
  return line;
}

function textContent(result: AgentToolResult<IpythonToolDetails>): string {
  return result.content
    .filter((block: { type: string; text?: string }) => block.type === "text")
    .map((block: { text?: string }) => block.text)
    .join("\n");
}

type IpythonDefinition = ToolDefinition<typeof ipythonParameters, IpythonToolDetails, IpythonRenderState>;

export const ipythonRenderers: Pick<IpythonDefinition, "renderCall" | "renderResult"> = {
  renderCall(args, theme, context): Component {
    startToolTimer(context);
    const code = str(args?.code);
    const inspect = args?.inspect === "namespace";
    const timeout = args?.timeout_ms;
    const timeoutSuffix = typeof timeout === "number" ? theme.fg("muted", ` (timeout ${timeout}ms)`) : "";
    const inspectSuffix = inspect ? theme.fg("muted", " (inspect namespace)") : "";
    const title = `${theme.fg("toolTitle", theme.bold(TOOL_NAME))}${timeoutSuffix}${inspectSuffix}`;
    const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
    component.clear();
    if (code === null && !inspect) {
      component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
      return component;
    }
    component.addChild(new Text(title, 0, 0));
    if (code === null) return component;
    if (code) {
      const state = context.state;
      state.scriptHighlighter ??= new SourceHighlighter();
      const highlighted = state.scriptHighlighter.highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "python", theme).join("\n");
      component.addChild(
        context.expanded
          ? new Text(highlighted, 0, 0)
          : new LinePreview({
              text: highlighted,
              maxVisualLines: CODE_PREVIEW_LINES,
              keep: "start",
              formatHint: (hidden) => expandHint(theme, hidden, "lines", context),
            }),
      );
    }
    return component;
  },

  renderResult(result, options, theme, context): Component {
    const timerText = toolTimerText(context, options.isPartial);
    const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
    component.clear();
    const calls = result.details?.calls ?? [];
    if (calls.length > 0) {
      const shown = options.expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
      const lines = shown.map((call: NestedCall) => formatCall(call, theme, options.expanded));
      if (shown.length < calls.length) {
        lines.unshift(
          `${theme.fg("muted", `... (${calls.length - shown.length} earlier calls,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
        );
      }
      component.addChild(new Spacer(1));
      component.addChild(new Text(lines.join("\n"), 0, 0));
    }
    const raw = stripTerminalSequences(textContent(result));
    const output = options.isPartial ? "" : stripResultHeader(raw).replace(/\r/g, "").trim();
    if (output) {
      const color = context.isError ? "error" : "toolOutput";
      const styled = replaceTabs(output)
        .split("\n")
        .map((line) => theme.fg(color, line))
        .join("\n");
      component.addChild(new Spacer(1));
      if (options.expanded) {
        component.addChild(new Text(styled, 0, 0));
      } else {
        component.addChild(
          new LinePreview({
            text: styled,
            maxVisualLines: OUTPUT_PREVIEW_LINES,
            keep: "start",
            formatHint: (hidden) => expandHint(theme, hidden, "lines", context),
          }),
        );
        const fullOutputPath = result.details?.fullOutputPath;
        if (fullOutputPath) component.addChild(new Text(theme.fg("muted", `Full output: ${fullOutputPath}`), 0, 0));
      }
    }
    if (timerText) {
      component.addChild(new Spacer(1));
      component.addChild(new Text(theme.fg("muted", timerText), 0, 0));
    }
    return component;
  },
};
