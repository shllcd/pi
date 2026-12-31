const IMPORTANT_LINE =
  /(error|failed|failure|exception|traceback|timed out|timeout|exit code|exit status|assert|panic|fatal|warning|warn:|passed|passing|\bok\b|skip|not found|enoent|eacces|permission denied|refused|segmentation)/i;

const HEAD_SHARE = 0.35;
const TAIL_SHARE = 0.35;
const MARKER_RESERVE = 128;

function boundarySlice(text: string, start: number, end: number, fromEnd: boolean): string {
  const candidate = text.slice(start, end);
  if (!fromEnd) {
    const newline = candidate.lastIndexOf("\n");
    return newline >= candidate.length / 2 ? candidate.slice(0, newline) : candidate;
  }
  const newline = candidate.indexOf("\n");
  return newline !== -1 && newline <= candidate.length / 2 ? candidate.slice(newline + 1) : candidate;
}

export function budgetText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headBudget = Math.floor(maxChars * HEAD_SHARE);
  const tailBudget = Math.floor(maxChars * TAIL_SHARE);
  const head = boundarySlice(text, 0, headBudget, false);
  const tail = boundarySlice(text, text.length - tailBudget, text.length, true);
  const middleStart = head.length;
  const middleEnd = text.length - tail.length;
  const middle = middleStart < middleEnd ? text.slice(middleStart, middleEnd) : "";
  const headLines = new Set(head.split("\n"));
  const tailLines = new Set(tail.split("\n"));
  const important: string[] = [];
  let used = head.length + tail.length + MARKER_RESERVE;
  for (const line of middle.split("\n")) {
    if (used + line.length + 1 > maxChars) break;
    if (headLines.has(line) || tailLines.has(line)) continue;
    if (!IMPORTANT_LINE.test(line)) continue;
    important.push(line);
    used += line.length + 1;
  }
  const kept = head.length + tail.length + important.reduce((sum, line) => sum + line.length + 1, 0);
  const marker = `[... truncated ${Math.max(0, text.length - kept)} chars; kept ${important.length} matching lines ...]`;
  return [head, marker, ...important, "[... tail ...]", tail].join("\n");
}
