export interface OutputLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
}

export interface LimitedText {
  readonly text: string;
  readonly full?: string;
}

const HEAD_SHARE = 0.2;
const COMPLETED = "Python completed";
const FAILED = "Python failed";
const WALL_TIME_PREFIX = "Wall time ";
const SECONDS_SUFFIX = " seconds";
const OUTPUT_PREFIX = "Output:\n";

export function formatResultHeader(ok: boolean, durationMs: number): string {
  return `${ok ? COMPLETED : FAILED}\n${WALL_TIME_PREFIX}${(durationMs / 1000).toFixed(1)}${SECONDS_SUFFIX}\n${OUTPUT_PREFIX}`;
}

export function stripResultHeader(text: string): string {
  const status = text.startsWith(`${COMPLETED}\n`) ? COMPLETED : text.startsWith(`${FAILED}\n`) ? FAILED : undefined;
  if (status === undefined) return text;
  const rest = text.slice(status.length + 1);
  const newline = rest.indexOf("\n");
  if (newline < 0) return text;
  const wall = rest.slice(0, newline);
  if (!wall.startsWith(WALL_TIME_PREFIX) || !wall.endsWith(SECONDS_SUFFIX)) return text;
  const value = wall.slice(WALL_TIME_PREFIX.length, wall.length - SECONDS_SUFFIX.length);
  if (!/^\d+(?:\.\d+)?$/.test(value)) return text;
  const after = rest.slice(newline + 1);
  if (!after.startsWith(OUTPUT_PREFIX)) return text;
  return after.slice(OUTPUT_PREFIX.length);
}

export function limitText(text: string, limits: OutputLimits, spillPath: string): LimitedText {
  const bytes = Buffer.byteLength(text);
  const lines = text.split("\n").length;
  if (bytes <= limits.maxBytes && lines <= limits.maxLines) return { text };
  const headBytes = Math.floor(limits.maxBytes * HEAD_SHARE);
  const tailBytes = limits.maxBytes - headBytes;
  const buffer = Buffer.from(text);
  const head = buffer.subarray(0, headBytes).toString("utf8");
  const tail = buffer.subarray(Math.max(headBytes, buffer.length - tailBytes)).toString("utf8");
  const keptBytes = Buffer.byteLength(head) + Buffer.byteLength(tail);
  const removedBytes = Math.max(0, bytes - keptBytes);
  const headLines = head.split("\n").length - 1;
  const tailLines = tail.split("\n").length - 1;
  const removedLines = Math.max(0, lines - 1 - headLines - tailLines);
  const marker = `\n[... ${removedBytes} bytes / ${removedLines} lines elided, full output in ${spillPath}]\n`;
  return { text: `${head}${marker}${tail}`, full: text };
}
