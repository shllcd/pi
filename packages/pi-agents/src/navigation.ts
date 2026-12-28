import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type ExtensionContext,
  type ExtensionUIContext,
  type Theme,
  type ToolDefinition,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  Key,
  Markdown,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
  type MarkdownTheme,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { JobListStatus } from "@shllcd/pi-jobs/src/api.ts";

export type AgentStatus = "queued" | "running" | "completed" | "failed" | "stopped";

export interface NavigableAgent {
  id: string;
  type: string;
  description: string;
  status: AgentStatus;
  depth: number;
  startedAt: number;
  completedAt?: number;
  error?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  usage: Usage;
  parentAgentId?: string;
}

export interface NavigableJob {
  id: string;
  command: string;
  status: JobListStatus;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
}

export interface ConversationMessage {
  role: string;
  content?: unknown;
  command?: string;
  output?: string;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  timestamp?: number;
}

export interface AgentConversation {
  messages(): readonly ConversationMessage[];
  subscribe(listener: () => void): () => void;
  cwd(): string;
  resolveTool(name: string): ToolRenderers | ToolDefinition<any, any, any> | undefined;
}

export interface AgentNavigationSource {
  listAgents(): readonly NavigableAgent[];
  listJobs?: () => readonly NavigableJob[];
  openConversation(agentId: string): AgentConversation | undefined;
  openJob?: (jobId: string) => AgentConversation | undefined;
  hideThinkingBlock?: () => boolean;
}

type RosterEntry = { kind: "main" } | { kind: "agent"; agent: NavigableAgent; prefix: string } | { kind: "job"; job: NavigableJob };
type ItemEntry = Exclude<RosterEntry, { kind: "main" }>;

const WIDGET_KEY = "pi-agents-fleet";
const MAX_VISIBLE_ROWS = 5;
const RESULT_MAX_CHARS = 16_000;
const CHROME_LINES = 7;
const FULLSCREEN_CHROME_LINES = 5;

function entryKey(entry: RosterEntry): string {
  if (entry.kind === "main") return "main";
  return entry.kind === "agent" ? `agent:${entry.agent.id}` : `job:${entry.job.id}`;
}

function jobDuration(job: NavigableJob): number {
  if (job.durationMs !== undefined) return job.durationMs;
  if (job.startedAt === undefined) return 0;
  return Math.max(0, (job.completedAt ?? Date.now()) - job.startedAt);
}

function statusIcon(status: string, theme: Theme): string {
  if (status === "running") return theme.fg("accent", "●");
  if (status === "completed") return theme.fg("success", "✓");
  if (status === "failed" || status === "timed_out") return theme.fg("error", "✗");
  return theme.fg("dim", "○");
}

function orderedAgents(agents: readonly NavigableAgent[]): Array<{ agent: NavigableAgent; prefix: string }> {
  const sorted = [...agents].sort((left, right) => left.startedAt - right.startedAt);
  const ids = new Set(sorted.map((agent) => agent.id));
  const children = new Map<string, NavigableAgent[]>();
  const roots: NavigableAgent[] = [];
  for (const agent of sorted) {
    if (agent.parentAgentId !== undefined && ids.has(agent.parentAgentId)) {
      const siblings = children.get(agent.parentAgentId) ?? [];
      siblings.push(agent);
      children.set(agent.parentAgentId, siblings);
    } else {
      roots.push(agent);
    }
  }
  const ordered: Array<{ agent: NavigableAgent; prefix: string }> = [];
  const visit = (agent: NavigableAgent, depth: number): void => {
    ordered.push({ agent, prefix: depth === 0 ? "" : `${"  ".repeat(depth - 1)}└ ` });
    for (const child of children.get(agent.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return ordered;
}

function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

function rightAlign(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  const maxLeft = Math.max(0, width - rightWidth - 1);
  const clampedLeft = truncateToWidth(left, maxLeft);
  const gap = Math.max(1, width - visibleWidth(clampedLeft) - rightWidth);
  return truncateToWidth(clampedLeft + " ".repeat(gap) + right, width);
}

function conversationOverlayOptions(tui?: TUI): OverlayOptions {
  return tui?.mode === "fullscreen"
    ? { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 }
    : { anchor: "center", width: "90%", maxHeight: "70%" };
}

function singleLine(text: string): string {
  return stripTerminalSequences(text).replace(/\s+/g, " ").trim();
}

function contentText(content: unknown): string {
  if (typeof content === "string") return stripTerminalSequences(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const block = part as { type?: string; text?: string; mimeType?: string };
    if (block.type === "text") parts.push(block.text ?? "");
    else if (block.type === "image") parts.push(`[image${block.mimeType ? ` ${block.mimeType}` : ""}]`);
  }
  return stripTerminalSequences(parts.join(""));
}

function shortValue(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) return "";
  const sanitized = singleLine(text);
  return sanitized.length > 80 ? `${sanitized.slice(0, 77)}...` : sanitized;
}

function formatArguments(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return shortValue(value);
  return stripTerminalSequences(
    Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => `${key}=${shortValue(entry)}`)
      .join(" "),
  );
}

function nativeThemeReady(): boolean {
  try {
    getMarkdownTheme().heading("probe");
    return true;
  } catch {
    return false;
  }
}

function fallbackMarkdownTheme(theme: Theme): MarkdownTheme {
  const sgr = (on: number, off: number) => (text: string) => `\x1b[${on}m${text}\x1b[${off}m`;
  return {
    heading: (text) => theme.bold(theme.fg("accent", text)),
    link: (text) => theme.fg("accent", text),
    linkUrl: (text) => theme.fg("muted", text),
    code: (text) => theme.fg("muted", text),
    codeBlock: (text) => theme.fg("muted", text),
    codeBlockBorder: (text) => theme.fg("dim", text),
    quote: (text) => theme.fg("muted", text),
    quoteBorder: (text) => theme.fg("dim", text),
    hr: (text) => theme.fg("dim", text),
    listBullet: (text) => theme.fg("accent", text),
    bold: (text) => theme.bold(text),
    italic: sgr(3, 23),
    underline: sgr(4, 24),
    strikethrough: sgr(9, 29),
  };
}

function formatKeyLabel(key: string): string {
  return key
    .split("+")
    .map((part) => {
      const display = process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
      return display.charAt(0).toUpperCase() + display.slice(1);
    })
    .join("+");
}

function toolResultContent(message: ConversationMessage): Array<{ type: string; text?: string; data?: string; mimeType?: string }> {
  if (typeof message.content === "string") return [{ type: "text", text: stripTerminalSequences(message.content) }];
  if (!Array.isArray(message.content)) return [];
  const blocks: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
  for (const part of message.content) {
    if (typeof part !== "object" || part === null) continue;
    const entry = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
    if (typeof entry.type !== "string") continue;
    blocks.push({
      type: entry.type,
      ...(typeof entry.text === "string" ? { text: stripTerminalSequences(entry.text) } : {}),
      ...(typeof entry.data === "string" ? { data: entry.data } : {}),
      ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
    });
  }
  return blocks;
}

class ConversationView implements Component {
  private readonly tui: TUI;
  private readonly source: AgentNavigationSource;
  private readonly agentId: string;
  private readonly conversation: AgentConversation;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: (result: undefined) => void;
  private readonly nativeTheme: boolean;
  private readonly markdownTheme: MarkdownTheme;
  private readonly hideThinkingBlock: boolean;
  private toolsExpanded: boolean;
  private readonly userComponents = new Map<ConversationMessage, UserMessageComponent>();
  private readonly assistantComponents = new Map<ConversationMessage, AssistantMessageComponent>();
  private readonly toolBlocks = new Map<
    string,
    { component: ToolExecutionComponent; result?: ConversationMessage; version?: number; expanded?: boolean }
  >();
  private scrollOffset = 0;
  private follow = true;
  private maxScroll = 0;
  private viewportHeight = 0;
  private closed = false;
  private unsubscribe: (() => void) | undefined;
  private version = 0;
  private cachedWidth: number | undefined;
  private cachedVersion = -1;
  private cachedMessageCount = -1;
  private cachedLines: string[] = [];

  constructor(
    tui: TUI,
    source: AgentNavigationSource,
    agentId: string,
    conversation: AgentConversation,
    theme: Theme,
    keybindings: KeybindingsManager,
    done: (result: undefined) => void,
    toolsExpanded = false,
  ) {
    this.tui = tui;
    this.source = source;
    this.agentId = agentId;
    this.conversation = conversation;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.toolsExpanded = toolsExpanded;
    this.nativeTheme = nativeThemeReady();
    this.markdownTheme = this.nativeTheme ? getMarkdownTheme() : fallbackMarkdownTheme(theme);
    this.hideThinkingBlock = source.hideThinkingBlock?.() ?? false;
    this.unsubscribe = conversation.subscribe(() => {
      if (this.closed) return;
      this.version += 1;
      this.tui.requestRender();
    });
  }

  render(width: number): readonly string[] {
    if (width < 6) return [];
    const theme = this.theme;
    const fullscreen = this.tui.mode === "fullscreen";
    const rows = Math.max(0, this.tui.terminal.rows);
    const chromeLines = fullscreen ? FULLSCREEN_CHROME_LINES : CHROME_LINES;
    const maxRows = fullscreen ? rows : Math.max(CHROME_LINES + 1, Math.floor((rows * 70) / 100));
    this.viewportHeight = Math.max(1, maxRows - chromeLines);
    const innerWidth = fullscreen ? Math.max(1, width - 2) : width - 4;
    const content = this.buildContentLines(innerWidth);
    this.maxScroll = Math.max(0, content.length - this.viewportHeight);
    if (this.follow) this.scrollOffset = this.maxScroll;
    else this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
    const agent = this.source.listAgents().find((entry) => entry.id === this.agentId);
    const job = agent === undefined ? this.source.listJobs?.().find((entry) => entry.id === this.agentId) : undefined;
    const status = job?.status ?? agent?.status ?? "stopped";
    const icon = statusIcon(status, theme);
    const header =
      job !== undefined
        ? `${icon} ${theme.bold(job.id)}  ${theme.fg("muted", singleLine(job.command === "" ? "(no command)" : job.command))}`
        : `${icon} ${theme.bold(agent?.type ?? "agent")}  ${theme.fg("muted", singleLine(agent?.description ?? this.agentId))}`;
    const metaParts: string[] = [];
    if (job !== undefined) {
      metaParts.push(job.status);
      metaParts.push(formatDuration(jobDuration(job)));
    } else if (agent !== undefined) {
      metaParts.push(agent.status);
      metaParts.push(formatDuration((agent.completedAt ?? Date.now()) - agent.startedAt));
      metaParts.push(`${formatTokens(agent.usage.totalTokens)} tokens`);
      if (agent.modelId !== undefined) metaParts.push(agent.provider === undefined ? agent.modelId : `${agent.provider}/${agent.modelId}`);
      if (agent.thinkingLevel !== undefined) metaParts.push(`thinking ${agent.thinkingLevel}`);
      if (agent.error !== undefined) metaParts.push(`error: ${singleLine(agent.error)}`);
    }
    const meta = theme.fg("dim", metaParts.join(" · "));
    const row = fullscreen
      ? (value: string): string => truncateToWidth(` ${value}`, width, "...", true)
      : (value: string): string =>
          `${theme.fg("border", "│")} ${truncateToWidth(value, innerWidth, "...", true)} ${theme.fg("border", "│")}`;
    const border = (left: string, right: string): string => theme.fg("border", `${left}${"─".repeat(Math.max(0, width - 2))}${right}`);
    const divider = row(theme.fg("dim", "─".repeat(Math.max(0, innerWidth))));
    const lines: string[] = fullscreen ? [row(header), row(meta), divider] : [border("╭", "╮"), row(header), row(meta), divider];
    const visible = content.slice(this.scrollOffset, this.scrollOffset + this.viewportHeight);
    for (let index = 0; index < this.viewportHeight; index += 1) lines.push(row(visible[index] ?? ""));
    const percent =
      content.length <= this.viewportHeight
        ? 100
        : Math.round(((this.scrollOffset + this.viewportHeight) / Math.max(1, content.length)) * 100);
    const expandKey = this.keybindings.getKeys("app.tools.expand")[0];
    const expandLabel = expandKey === undefined ? "Ctrl+O" : formatKeyLabel(expandKey);
    const leftHint = theme.fg(
      "dim",
      `↑↓ j/k scroll · PgUp/PgDn · Home/End · ${expandLabel} ${this.toolsExpanded ? "collapse" : "expand"} · Esc close`,
    );
    const rightHint = theme.fg("dim", `${content.length} lines · ${percent}%`);
    const footer =
      visibleWidth(leftHint) + visibleWidth(rightHint) + 1 <= innerWidth
        ? `${leftHint}${" ".repeat(Math.max(1, innerWidth - visibleWidth(leftHint) - visibleWidth(rightHint)))}${rightHint}`
        : leftHint;
    lines.push(divider, row(footer));
    if (!fullscreen) lines.push(border("╰", "╯"));
    return lines;
  }

  handleInput(data: string): void {
    if (this.closed || isKeyRelease(data)) return;
    if (
      this.keybindings.matches(data, "tui.select.cancel") ||
      matchesKey(data, Key.escape) ||
      matchesKey(data, "q") ||
      matchesKey(data, "ctrl+c")
    ) {
      this.close();
      return;
    }
    if (this.keybindings.matches(data, "app.tools.expand") || matchesKey(data, "ctrl+o")) {
      this.toolsExpanded = !this.toolsExpanded;
      this.cachedWidth = undefined;
      this.tui.requestRender();
      return;
    }
    const page = Math.max(1, this.viewportHeight - 2);
    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "up") || matchesKey(data, "k")) {
      this.scrollBy(-1);
    } else if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "down") || matchesKey(data, "j")) {
      this.scrollBy(1);
    } else if (this.keybindings.matches(data, "tui.select.pageUp") || matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) {
      this.scrollBy(-page);
    } else if (this.keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) {
      this.scrollBy(page);
    } else if (this.keybindings.matches(data, "tui.altScreen.top") || matchesKey(data, "home")) {
      this.scrollOffset = 0;
      this.follow = false;
      this.tui.requestRender();
    } else if (this.keybindings.matches(data, "tui.altScreen.bottom") || matchesKey(data, "end") || matchesKey(data, "ctrl+end")) {
      this.scrollOffset = this.maxScroll;
      this.follow = true;
      this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      this.scrollBy(event.wheelDelta ?? 0);
      return { handled: true, render: true };
    }
    return undefined;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    for (const component of this.userComponents.values()) component.invalidate();
    for (const component of this.assistantComponents.values()) component.invalidate();
    for (const block of this.toolBlocks.values()) block.component.invalidate();
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private scrollBy(delta: number): void {
    if (this.closed) return;
    const base = this.follow ? this.maxScroll : this.scrollOffset;
    const next = Math.max(0, Math.min(this.maxScroll, base + delta));
    this.scrollOffset = next;
    this.follow = next >= this.maxScroll;
    this.tui.requestRender();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.done(undefined);
  }

  private buildContentLines(width: number): string[] {
    const messages = this.conversation.messages();
    if (this.cachedWidth === width && this.cachedVersion === this.version && this.cachedMessageCount === messages.length) {
      return this.cachedLines;
    }
    const lines = this.nativeTheme ? this.buildNativeContentLines(messages, width) : this.buildFallbackContentLines(messages, width);
    this.cachedWidth = width;
    this.cachedVersion = this.version;
    this.cachedMessageCount = messages.length;
    this.cachedLines = lines;
    return lines;
  }

  private buildNativeContentLines(messages: readonly ConversationMessage[], width: number): string[] {
    const theme = this.theme;
    const results = new Map<string, ConversationMessage>();
    for (const message of messages) {
      if (message.role === "toolResult" && typeof message.toolCallId === "string") results.set(message.toolCallId, message);
    }
    const foldedCalls = new Set<string>();
    const lines: string[] = [];
    let hasContent = false;
    for (const message of messages) {
      if (message.role === "user") {
        const text = contentText(message.content).trim();
        if (text === "") continue;
        if (hasContent) lines.push("");
        lines.push(...this.userMessageLines(message, text, width));
        hasContent = true;
      } else if (message.role === "assistant") {
        lines.push(...this.assistantMessageLines(message, width));
        hasContent = true;
        const blocks = Array.isArray(message.content) ? message.content : [];
        const notRun =
          message.stopReason === "aborted"
            ? "Operation aborted"
            : message.stopReason === "error"
              ? typeof message.errorMessage === "string" && message.errorMessage !== ""
                ? message.errorMessage
                : "Error"
              : undefined;
        for (const block of blocks) {
          if (typeof block !== "object" || block === null) continue;
          const entry = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
          if (entry.type !== "toolCall" || typeof entry.id !== "string" || typeof entry.name !== "string") continue;
          foldedCalls.add(entry.id);
          lines.push(...this.toolBlockLines(entry.id, entry.name, entry.arguments, results.get(entry.id), notRun, width));
        }
      } else if (message.role === "toolResult") {
        if (typeof message.toolCallId === "string" && foldedCalls.has(message.toolCallId)) continue;
        lines.push(...this.orphanResultLines(message, width));
        hasContent = true;
      } else if (message.role === "bashExecution") {
        lines.push(...this.bashLines(message, width));
        hasContent = true;
      } else {
        continue;
      }
    }
    if (!hasContent) lines.push(theme.fg("dim", "(no messages yet)"));
    return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
  }

  private userMessageLines(message: ConversationMessage, text: string, width: number): readonly string[] {
    let component = this.userComponents.get(message);
    if (component === undefined) {
      component = new UserMessageComponent(text, this.markdownTheme, 1);
      this.userComponents.set(message, component);
    }
    return component.render(width);
  }

  private assistantMessageLines(message: ConversationMessage, width: number): readonly string[] {
    let component = this.assistantComponents.get(message);
    const assistant = message as unknown as AssistantMessage;
    if (component === undefined) {
      component = new AssistantMessageComponent(assistant, this.hideThinkingBlock, this.markdownTheme, "Thinking...", 1);
      this.assistantComponents.set(message, component);
    } else {
      component.updateContent(assistant);
    }
    return component.render(width);
  }

  private toolBlockLines(
    toolCallId: string,
    toolName: string,
    args: unknown,
    result: ConversationMessage | undefined,
    notRun: string | undefined,
    width: number,
  ): readonly string[] {
    let block = this.toolBlocks.get(toolCallId);
    if (block === undefined) {
      const component = new ToolExecutionComponent(
        toolName,
        toolCallId,
        args,
        { showImages: false, outputPad: 1 },
        this.conversation.resolveTool(toolName) ?? {},
        this.tui,
        this.conversation.cwd(),
      );
      component.setExpanded(this.toolsExpanded);
      if (notRun !== undefined && result === undefined) {
        component.updateResult({ content: [{ type: "text", text: notRun }], isError: true });
      }
      block = { component, expanded: this.toolsExpanded, version: this.version };
      this.toolBlocks.set(toolCallId, block);
    } else if (block.expanded !== this.toolsExpanded) {
      block.component.setExpanded(this.toolsExpanded);
      block.expanded = this.toolsExpanded;
    }
    if (result !== undefined) {
      if (block.result !== result || block.version !== this.version) {
        block.result = result;
        block.version = this.version;
        block.component.updateResult({
          content: toolResultContent(result),
          ...(result.details === undefined ? {} : { details: result.details }),
          isError: result.isError === true,
          ...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
        });
      }
    } else if (block.version !== this.version) {
      block.version = this.version;
    }
    return block.component.render(width);
  }

  private orphanResultLines(message: ConversationMessage, width: number): string[] {
    const text = contentText(message.content).trim();
    if (text === "") return [];
    const theme = this.theme;
    const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
    const capped =
      text.length > RESULT_MAX_CHARS ? `${text.slice(0, RESULT_MAX_CHARS)}\n... (${text.length - RESULT_MAX_CHARS} more characters)` : text;
    const markdown = new Markdown(capped, 0, 0, this.markdownTheme, {
      color: (content) => theme.fg(message.isError === true ? "error" : "toolOutput", content),
    });
    return [theme.fg("dim", `[Result: ${toolName}${message.isError === true ? " · error" : ""}]`), ...markdown.render(width)];
  }

  private bashLines(message: ConversationMessage, width: number): string[] {
    const bash = message as unknown as { command?: unknown; output?: unknown };
    if (typeof bash.command !== "string") return [];
    const theme = this.theme;
    const lines = [theme.fg("muted", `  $ ${singleLine(bash.command)}`)];
    const output = typeof bash.output === "string" ? stripTerminalSequences(bash.output).trim() : "";
    if (output !== "") {
      const capped =
        output.length > RESULT_MAX_CHARS
          ? `${output.slice(0, RESULT_MAX_CHARS)}\n... (${output.length - RESULT_MAX_CHARS} more characters)`
          : output;
      const markdown = new Markdown(capped, 0, 0, this.markdownTheme, {
        color: (content) => theme.fg("toolOutput", content),
      });
      lines.push(...markdown.render(width));
    }
    return lines;
  }

  private buildFallbackContentLines(messages: readonly ConversationMessage[], width: number): string[] {
    const theme = this.theme;
    const lines: string[] = [];
    let needsSeparator = false;
    for (const message of messages) {
      if (message.role === "user") {
        const text = contentText(message.content).trim();
        if (text === "") continue;
        if (needsSeparator) lines.push(theme.fg("dim", "───"));
        lines.push(theme.fg("accent", "[User]"));
        lines.push(...wrapTextWithAnsi(text, width));
      } else if (message.role === "assistant") {
        const blocks = Array.isArray(message.content) ? message.content : [];
        const textParts: string[] = [];
        const calls: Array<{ name: string; arguments?: unknown }> = [];
        for (const block of blocks) {
          if (typeof block !== "object" || block === null) continue;
          const entry = block as { type?: string; text?: string; name?: string; arguments?: unknown };
          if (entry.type === "text" && typeof entry.text === "string") textParts.push(entry.text);
          if (entry.type === "toolCall" && typeof entry.name === "string") calls.push({ name: entry.name, arguments: entry.arguments });
        }
        const text = textParts.join("\n").trim();
        if (text === "" && calls.length === 0) continue;
        if (needsSeparator) lines.push(theme.fg("dim", "───"));
        lines.push(theme.bold("[Assistant]"));
        if (text !== "") lines.push(...wrapTextWithAnsi(text, width));
        for (const call of calls) {
          const args = formatArguments(call.arguments);
          lines.push(theme.fg("muted", truncateToWidth(`  → ${call.name}${args === "" ? "" : ` ${args}`}`, width)));
        }
      } else if (message.role === "toolResult") {
        const text = contentText(message.content).trim();
        if (text === "") continue;
        if (needsSeparator) lines.push(theme.fg("dim", "───"));
        const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
        lines.push(theme.fg("dim", `[Result: ${toolName}${message.isError === true ? " · error" : ""}]`));
        const capped =
          text.length > RESULT_MAX_CHARS
            ? `${text.slice(0, RESULT_MAX_CHARS)}\n... (${text.length - RESULT_MAX_CHARS} more characters)`
            : text;
        for (const line of wrapTextWithAnsi(capped, width)) lines.push(theme.fg("dim", line));
      } else if (message.role === "bashExecution") {
        const command = typeof message.command === "string" ? singleLine(message.command) : "";
        if (command === "") continue;
        if (needsSeparator) lines.push(theme.fg("dim", "───"));
        lines.push(theme.fg("muted", `  $ ${command}`));
        const output = typeof message.output === "string" ? stripTerminalSequences(message.output).trim() : "";
        if (output !== "") {
          const capped =
            output.length > RESULT_MAX_CHARS
              ? `${output.slice(0, RESULT_MAX_CHARS)}\n... (${output.length - RESULT_MAX_CHARS} more characters)`
              : output;
          lines.push(...wrapTextWithAnsi(capped, width));
        }
      } else {
        continue;
      }
      needsSeparator = true;
    }
    if (lines.length === 0) lines.push(theme.fg("dim", "(no messages yet)"));
    return lines;
  }
}

export class AgentNavigator {
  private readonly source: AgentNavigationSource;
  private ui: ExtensionUIContext | undefined;
  private widgetTui: TUI | undefined;
  private inputUnsub: (() => void) | undefined;
  private widgetRegistered = false;
  private attached = false;
  private listVisible = true;
  private active = false;
  private selectedIndex = 0;
  private selectedKey: string | undefined;
  private selectedKeyIndex = 0;
  private hoverIndex: number | undefined;
  private viewingKey: string | undefined;
  private viewerOpen = false;
  private viewerRender: (() => void) | undefined;
  private viewerClose: (() => void) | undefined;
  private lineRoster: Array<string | undefined> = [];

  constructor(source: AgentNavigationSource) {
    this.source = source;
  }

  attach(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") {
      this.detach();
      return;
    }
    if (this.attached && this.ui === ctx.ui) {
      this.refresh();
      return;
    }
    this.detach();
    this.ui = ctx.ui;
    this.attached = true;
    this.inputUnsub = ctx.ui.onTerminalInput((data) => this.handleInput(data));
    this.refresh();
  }

  detach(): void {
    const close = this.viewerClose;
    this.viewerClose = undefined;
    this.viewerRender = undefined;
    close?.();
    this.viewerOpen = false;
    this.viewingKey = undefined;
    this.inputUnsub?.();
    this.inputUnsub = undefined;
    if (this.ui !== undefined && this.widgetRegistered) this.ui.setWidget(WIDGET_KEY, undefined);
    this.widgetRegistered = false;
    this.widgetTui = undefined;
    this.ui = undefined;
    this.attached = false;
    this.listVisible = true;
    this.active = false;
    this.hoverIndex = undefined;
    this.selectedIndex = 0;
    this.selectedKey = undefined;
    this.lineRoster = [];
  }

  refresh(): void {
    if (this.ui === undefined || !this.attached) return;
    const roster = this.roster();
    if (roster.length <= 1 || !this.listVisible) {
      if (this.widgetRegistered) {
        this.ui.setWidget(WIDGET_KEY, undefined);
        this.widgetRegistered = false;
        this.widgetTui = undefined;
      }
      this.active = false;
      this.hoverIndex = undefined;
      this.selectedIndex = 0;
      this.selectedKey = undefined;
      this.lineRoster = [];
      this.viewerRender?.();
      return;
    }
    this.clampSelection(roster);
    if (!this.widgetRegistered) {
      this.ui.setWidget(
        WIDGET_KEY,
        (tui, theme) => {
          this.widgetTui = tui;
          return {
            render: (width) => this.renderBar(width, theme),
            invalidate: () => {
              this.lineRoster = [];
            },
            handleMouse: (event) => this.handleMouse(event),
          };
        },
        { placement: "belowEditor" },
      );
      this.widgetRegistered = true;
    } else {
      this.widgetTui?.requestRender();
    }
    this.viewerRender?.();
  }

  async showAgents(ui: ExtensionUIContext): Promise<void> {
    while (true) {
      const items = this.roster().filter((entry): entry is ItemEntry => entry.kind !== "main");
      if (items.length === 0) {
        ui.notify("No agents or jobs.", "info");
        return;
      }
      const labels = items.map((entry, index) => {
        if (entry.kind === "agent") {
          const elapsed = formatDuration((entry.agent.completedAt ?? Date.now()) - entry.agent.startedAt);
          return `${index + 1}. ${singleLine(entry.agent.type)} — ${singleLine(entry.agent.description)} · ${entry.agent.status} · ${elapsed}`;
        }
        const elapsed = formatDuration(jobDuration(entry.job));
        return `${index + 1}. ${singleLine(entry.job.id)} — ${singleLine(entry.job.command)} · ${entry.job.status} · ${elapsed}`;
      });
      const selected = await ui.select("Agents", labels);
      if (selected === undefined) return;
      const index = labels.indexOf(selected);
      const entry = items[index];
      if (entry === undefined) return;
      await this.openEntry(ui, entry);
    }
  }

  private roster(): RosterEntry[] {
    const agents = orderedAgents(this.source.listAgents());
    const jobs = this.source.listJobs?.() ?? [];
    return [
      { kind: "main" },
      ...agents.map(({ agent, prefix }) => ({ kind: "agent" as const, agent, prefix })),
      ...jobs.map((job) => ({ kind: "job" as const, job })),
    ];
  }

  private clampSelection(roster: readonly RosterEntry[]): void {
    if (this.selectedKey !== undefined && this.selectedIndex === this.selectedKeyIndex) {
      const index = roster.findIndex((entry) => entryKey(entry) === this.selectedKey);
      if (index >= 0) this.selectedIndex = index;
    }
    const max = roster.length - 1;
    this.selectedIndex = Math.max(0, Math.min(max, this.selectedIndex));
    const selected = roster[this.selectedIndex];
    if (selected !== undefined) {
      this.selectedKey = entryKey(selected);
      this.selectedKeyIndex = this.selectedIndex;
    }
    if (this.hoverIndex !== undefined && this.hoverIndex > max) this.hoverIndex = undefined;
  }

  private deactivate(): void {
    this.active = false;
    this.selectedIndex = 0;
    this.hoverIndex = undefined;
    this.clampSelection(this.roster());
    this.refresh();
  }

  private handleInput(data: string): { consume?: boolean; data?: string } | undefined {
    if (this.ui === undefined || this.viewerOpen) return undefined;
    if (isKeyRelease(data)) return undefined;
    if (this.active && this.hoverIndex !== undefined) this.selectedIndex = this.hoverIndex;
    this.hoverIndex = undefined;
    if (!this.editorHasFocus()) {
      if (this.active) this.deactivate();
      return undefined;
    }
    const roster = this.roster();
    if (matchesKey(data, "left") && roster.length > 1 && this.ui.getEditorText() === "") {
      this.listVisible = !this.listVisible;
      this.active = false;
      this.hoverIndex = undefined;
      this.selectedIndex = 0;
      this.selectedKey = undefined;
      this.refresh();
      return { consume: true };
    }
    if (!this.active) {
      if (this.listVisible && matchesKey(data, "down") && roster.length > 1 && this.ui.getEditorText() === "") {
        this.active = true;
        this.selectedIndex = 0;
        this.clampSelection(roster);
        this.refresh();
        return { consume: true };
      }
      return undefined;
    }
    this.clampSelection(roster);
    if (matchesKey(data, "down")) {
      this.selectedIndex = Math.min(roster.length - 1, this.selectedIndex + 1);
      this.clampSelection(roster);
      this.refresh();
      return { consume: true };
    }
    if (matchesKey(data, "up")) {
      if (this.selectedIndex === 0) {
        this.deactivate();
        return { consume: true };
      }
      this.selectedIndex -= 1;
      this.clampSelection(roster);
      this.refresh();
      return { consume: true };
    }
    if (matchesKey(data, "escape")) {
      this.deactivate();
      return { consume: true };
    }
    if (matchesKey(data, Key.enter)) {
      this.openSelected();
      return { consume: true };
    }
    this.deactivate();
    return undefined;
  }

  private handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.ui === undefined || this.viewerOpen || !this.editorHasFocus()) return undefined;
    const key = this.lineRoster[event.y];
    const index = this.indexForKey(key);
    if (event.type === "move") {
      if (this.hoverIndex === index) return undefined;
      this.hoverIndex = index >= 0 ? index : undefined;
      this.widgetTui?.requestRender();
      return { handled: true, render: true };
    }
    if (index < 0 || event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true, render: false };
    if (event.type === "click") {
      this.hoverIndex = undefined;
      const roster = this.roster();
      const entry = roster[index];
      if (entry === undefined) return undefined;
      this.selectedIndex = index;
      this.selectedKey = entryKey(entry);
      this.selectedKeyIndex = index;
      this.openSelected();
      return { handled: true, render: true };
    }
    return undefined;
  }

  private indexForKey(key: string | undefined): number {
    if (key === undefined) return -1;
    return this.roster().findIndex((entry) => entryKey(entry) === key);
  }

  private editorHasFocus(): boolean {
    const tui = this.widgetTui;
    if (tui === undefined) return true;
    const runtime = tui as unknown as {
      getFocusedComponent?: () => Component | null;
      focusedComponent?: Component | null;
    };
    const focused = (typeof runtime.getFocusedComponent === "function" ? runtime.getFocusedComponent() : runtime.focusedComponent) ?? null;
    if (focused === null) return true;
    const candidate = focused as { getText?: unknown; setText?: unknown };
    return typeof candidate.getText === "function" && typeof candidate.setText === "function";
  }

  private openSelected(): void {
    const entry = this.roster()[this.selectedIndex];
    if (entry === undefined) return;
    if (entry.kind === "main") {
      this.deactivate();
      return;
    }
    if (this.ui === undefined) return;
    void this.openEntry(this.ui, entry);
  }

  private openEntry(ui: ExtensionUIContext, entry: ItemEntry): Promise<void> {
    if (this.viewerOpen) return Promise.resolve();
    const itemId = entry.kind === "agent" ? entry.agent.id : entry.job.id;
    const conversation = entry.kind === "agent" ? this.source.openConversation(itemId) : this.source.openJob?.(itemId);
    if (conversation === undefined) {
      if (entry.kind === "agent") {
        ui.notify(`Agent "${singleLine(entry.agent.description || itemId)}" (${entry.agent.status}) has no conversation to view.`, "info");
      } else {
        ui.notify(`Job "${singleLine(entry.job.command || itemId)}" (${entry.job.status}) has no output to view.`, "info");
      }
      return Promise.resolve();
    }
    let overlayOptions = conversationOverlayOptions();
    this.viewerOpen = true;
    this.viewingKey = entryKey(entry);
    let promise: Promise<undefined>;
    try {
      promise = ui.custom<undefined>(
        (tui, theme, keybindings, done) => {
          overlayOptions = conversationOverlayOptions(tui);
          this.viewerClose = () => done(undefined);
          this.viewerRender = () => tui.requestRender();
          const toolsExpanded = typeof ui.getToolsExpanded === "function" ? ui.getToolsExpanded() : false;
          return new ConversationView(tui, this.source, itemId, conversation, theme, keybindings, done, toolsExpanded);
        },
        {
          overlay: true,
          overlayOptions: () => overlayOptions,
        },
      );
    } catch (error) {
      this.viewerOpen = false;
      this.viewingKey = undefined;
      this.refresh();
      throw error;
    }
    return promise.finally(() => {
      this.viewerClose = undefined;
      this.viewerRender = undefined;
      this.viewerOpen = false;
      this.viewingKey = undefined;
      this.refresh();
    });
  }

  private renderBar(width: number, theme: Theme): string[] {
    const roster = this.roster();
    if (!this.listVisible || roster.length <= 1) {
      this.lineRoster = [];
      return [];
    }
    const lines: string[] = [];
    const keys: Array<string | undefined> = [];
    const push = (line: string, key?: string): void => {
      lines.push(truncateToWidth(line, width));
      keys.push(key);
    };
    const hint = this.active ? "↑↓ select · enter view · esc back · ← hide" : "← hide list · ↓ navigate";
    push(`  ${theme.fg("dim", hint)}`);
    push("");
    const cursor = this.hoverIndex ?? (this.active ? Math.min(this.selectedIndex, roster.length - 1) : undefined);
    const mainSelected = cursor === 0;
    const mainGutter = mainSelected ? theme.fg("accent", "❯ ") : "  ";
    const mainDot = this.viewingKey === undefined ? theme.fg("accent", "●") : theme.fg("dim", "○");
    const mainLabel = mainSelected ? theme.bold(theme.fg("text", "main")) : theme.fg("muted", "main");
    push(`${mainGutter}${mainDot} ${mainLabel}`, "main");
    const entries = roster.slice(1);
    const effectiveIndex = cursor ?? this.selectedIndex;
    let start = 0;
    if (effectiveIndex > 0) {
      const selectedAgentIndex = effectiveIndex - 1;
      start = Math.max(0, Math.min(selectedAgentIndex - Math.floor(MAX_VISIBLE_ROWS / 2), entries.length - MAX_VISIBLE_ROWS));
    }
    const end = Math.min(entries.length, start + MAX_VISIBLE_ROWS);
    if (start > 0) push(rightAlign("", theme.fg("dim", `↑ ${start} more`), width));
    for (let offset = start; offset < end; offset += 1) {
      const entry = entries[offset];
      if (entry === undefined || entry.kind === "main") continue;
      const rosterIndex = offset + 1;
      const selected = cursor === rosterIndex;
      const gutter = selected ? theme.fg("accent", "❯ ") : "  ";
      const key = entryKey(entry);
      const dot = key === this.viewingKey ? theme.fg("accent", "●") : theme.fg("dim", "○");
      if (entry.kind === "agent") {
        const prefix = entry.prefix === "" ? "" : theme.fg("dim", entry.prefix);
        const type = selected ? theme.bold(theme.fg("text", entry.agent.type)) : theme.fg("muted", entry.agent.type);
        const label = singleLine(entry.agent.description);
        const description = selected ? theme.fg("text", label) : theme.fg("muted", label);
        const elapsed = formatDuration((entry.agent.completedAt ?? Date.now()) - entry.agent.startedAt);
        const stats = `${entry.agent.status} · ${elapsed} · ${formatTokens(entry.agent.usage.totalTokens)}`;
        const left = `${gutter}${prefix}${dot} ${type}  ${description}`;
        const right = selected ? theme.fg("text", stats) : theme.fg("dim", stats);
        push(rightAlign(left, right, width), key);
      } else {
        const type = selected ? theme.bold(theme.fg("text", entry.job.id)) : theme.fg("muted", entry.job.id);
        const label = singleLine(entry.job.command === "" ? "(no command)" : entry.job.command);
        const description = selected ? theme.fg("text", label) : theme.fg("muted", label);
        const elapsed = formatDuration(jobDuration(entry.job));
        const stats = `${entry.job.status} · ${elapsed}`;
        const left = `${gutter}${dot} ${type}  ${description}`;
        const right = selected ? theme.fg("text", stats) : theme.fg("dim", stats);
        push(rightAlign(left, right, width), key);
      }
    }
    const hiddenBelow = entries.length - end;
    if (hiddenBelow > 0) push(rightAlign("", theme.fg("dim", `↓ ${hiddenBelow} more`), width));
    push("");
    this.lineRoster = keys;
    return lines;
  }
}
