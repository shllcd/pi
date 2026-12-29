import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TuiMouseEvent, type TuiMouseEventResult, type TUI } from "@earendil-works/pi-tui";

const WIDGET_KEY = "pi-agents-fleet";
const MAX_VISIBLE_ROWS = 5;

export interface FleetBarEntry {
  key: string;
  indent: string;
  title: string;
  description: string;
  status: string;
  elapsedMs: number;
  tokens?: number;
}

export interface FleetBarOptions {
  entries: () => readonly FleetBarEntry[];
  cursorIndex: () => number | undefined;
  selectedIndex: () => number;
  viewingKey: () => string | undefined;
  isActive: () => boolean;
  onMouse: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
}

export interface FleetBar {
  show(): void;
  hide(): void;
  isOpen(): boolean;
  refresh(): void;
  hitTest(y: number): number;
  tui(): TUI | undefined;
  dispose(): void;
}

export function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

export function statusIcon(status: string, theme: Theme): string {
  if (status === "running") return theme.fg("accent", "●");
  if (status === "completed") return theme.fg("success", "✓");
  if (status === "failed" || status === "timed_out") return theme.fg("error", "✗");
  return theme.fg("dim", "○");
}

function rightAlign(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  const maxLeft = Math.max(0, width - rightWidth - 1);
  const clampedLeft = truncateToWidth(left, maxLeft);
  const gap = Math.max(1, width - visibleWidth(clampedLeft) - rightWidth);
  return truncateToWidth(clampedLeft + " ".repeat(gap) + right, width);
}

function renderBar(width: number, theme: Theme, options: FleetBarOptions, rowKeys: number[]): readonly string[] {
  const entries = options.entries();
  if (entries.length === 0) {
    rowKeys.length = 0;
    return [];
  }
  const lines: string[] = [];
  const keys: number[] = [];
  const push = (line: string, key?: number): void => {
    lines.push(truncateToWidth(line, width));
    keys.push(key ?? -1);
  };
  const hint = options.isActive() ? "↑↓ select · enter view · esc back · ← hide" : "← hide list · ↓ navigate";
  push(`  ${theme.fg("dim", hint)}`);
  push("");
  const cursor = options.cursorIndex();
  const mainSelected = cursor === 0;
  const mainGutter = mainSelected ? theme.fg("accent", "❯ ") : "  ";
  const mainDot = options.viewingKey() === undefined ? theme.fg("accent", "●") : theme.fg("dim", "○");
  const mainLabel = mainSelected ? theme.bold(theme.fg("text", "main")) : theme.fg("muted", "main");
  push(`${mainGutter}${mainDot} ${mainLabel}`, 0);
  const effectiveIndex = cursor ?? options.selectedIndex();
  let start = 0;
  if (effectiveIndex > 0) {
    const selectedEntryIndex = effectiveIndex - 1;
    start = Math.max(0, Math.min(selectedEntryIndex - Math.floor(MAX_VISIBLE_ROWS / 2), entries.length - MAX_VISIBLE_ROWS));
  }
  const end = Math.min(entries.length, start + MAX_VISIBLE_ROWS);
  if (start > 0) push(rightAlign("", theme.fg("dim", `↑ ${start} more`), width));
  for (let offset = start; offset < end; offset += 1) {
    const entry = entries[offset];
    if (entry === undefined) continue;
    const selected = cursor === offset + 1;
    const gutter = selected ? theme.fg("accent", "❯ ") : "  ";
    const dot = entry.key === options.viewingKey() ? theme.fg("accent", "●") : theme.fg("dim", "○");
    const indent = entry.indent === "" ? "" : theme.fg("dim", entry.indent);
    const title = selected ? theme.bold(theme.fg("text", entry.title)) : theme.fg("muted", entry.title);
    const description = selected ? theme.fg("text", entry.description) : theme.fg("muted", entry.description);
    const stats =
      entry.tokens === undefined
        ? `${entry.status} · ${formatDuration(entry.elapsedMs)}`
        : `${entry.status} · ${formatDuration(entry.elapsedMs)} · ${formatTokens(entry.tokens)}`;
    const left = `${gutter}${indent}${dot} ${title}  ${description}`;
    const right = selected ? theme.fg("text", stats) : theme.fg("dim", stats);
    push(rightAlign(left, right, width), offset + 1);
  }
  const hiddenBelow = entries.length - end;
  if (hiddenBelow > 0) push(rightAlign("", theme.fg("dim", `↓ ${hiddenBelow} more`), width));
  push("");
  rowKeys.length = 0;
  rowKeys.push(...keys);
  return lines;
}

export function createFleetBar(ui: ExtensionUIContext, options: FleetBarOptions): FleetBar {
  let registered = false;
  let widgetTui: TUI | undefined;
  let rowKeys: number[] = [];
  const hide = (): void => {
    if (!registered) return;
    ui.setWidget(WIDGET_KEY, undefined);
    registered = false;
    widgetTui = undefined;
    rowKeys = [];
  };
  return {
    show(): void {
      if (registered) return;
      ui.setWidget(
        WIDGET_KEY,
        (tui, theme) => {
          widgetTui = tui;
          return {
            render: (width) => renderBar(width, theme, options, rowKeys),
            invalidate: () => {
              rowKeys = [];
            },
            handleMouse: (event) => options.onMouse(event),
          };
        },
        { placement: "belowEditor" },
      );
      registered = true;
    },
    hide,
    isOpen: () => registered,
    refresh: () => widgetTui?.requestRender(),
    hitTest: (y) => rowKeys[y] ?? -1,
    tui: () => widgetTui,
    dispose: hide,
  };
}
