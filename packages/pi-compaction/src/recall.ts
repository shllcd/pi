import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

export const RECALL_DEFAULT_MAX_CHARS = 2000;
export const RECALL_MIN_MAX_CHARS = 200;
export const RECALL_MAX_MAX_CHARS = 20000;

const RECALL_MAX_MATCHES = 3;
const SNIPPET_BEFORE = 120;
const SNIPPET_AFTER = 260;
const TRUNCATION_MARKER = "\n...[truncated]";

interface RecallResult {
  text: string;
  returnedMatches: number;
  searchedEntries: number;
  omittedEntries: number;
  isError: boolean;
}

interface RecallMatch {
  entryId: string;
  role: string;
  snippet: string;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (typeof block !== "object" || block === null) continue;
    const record = block as Record<string, unknown>;
    if (typeof record.text === "string") {
      parts.push(record.text);
      continue;
    }
    if (typeof record.thinking === "string") {
      parts.push(record.thinking);
      continue;
    }
    if (record.type === "toolCall" && typeof record.name === "string") {
      parts.push(`${record.name} ${JSON.stringify(record.arguments ?? {})}`);
    }
  }
  return parts.join("\n");
}

function messageText(entry: SessionMessageEntry): { role: string; text: string } {
  const message = entry.message as unknown;
  if (typeof message !== "object" || message === null) return { role: "unknown", text: "" };
  const record = message as Record<string, unknown>;
  const role = typeof record.role === "string" ? record.role : "unknown";
  return { role, text: contentText(record.content) };
}

function omittedEnd(entries: readonly SessionEntry[]): number {
  let end = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.type !== "compaction") continue;
    const kept = entries.findIndex((candidate) => candidate.id === entry.firstKeptEntryId);
    end = kept >= 0 ? kept : index;
  }
  return end;
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - TRUNCATION_MARKER.length))}${TRUNCATION_MARKER}`;
}

function clampRecallChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return RECALL_DEFAULT_MAX_CHARS;
  return Math.min(RECALL_MAX_MAX_CHARS, Math.max(RECALL_MIN_MAX_CHARS, Math.trunc(value)));
}

export function recallHistory(entries: readonly SessionEntry[], query: string, maxChars: number | undefined): RecallResult {
  const normalizedQuery = query.trim().toLowerCase();
  const charBudget = clampRecallChars(maxChars);
  const end = omittedEnd(entries);
  const history = entries.slice(0, end).filter((entry): entry is SessionMessageEntry => entry.type === "message");
  const result = {
    text: "",
    returnedMatches: 0,
    searchedEntries: history.length,
    omittedEntries: history.length,
    isError: false,
  };
  if (normalizedQuery.length === 0) {
    return { ...result, text: "Query must not be empty.", isError: true };
  }
  if (history.length === 0) {
    return { ...result, text: "No omitted session history is available." };
  }
  const matches: RecallMatch[] = [];
  for (const entry of history) {
    if (matches.length >= RECALL_MAX_MATCHES) break;
    const { role, text } = messageText(entry);
    if (text.length === 0) continue;
    const index = text.toLowerCase().indexOf(normalizedQuery);
    if (index < 0) continue;
    const from = Math.max(0, index - SNIPPET_BEFORE);
    const to = Math.min(text.length, index + normalizedQuery.length + SNIPPET_AFTER);
    const snippet = text.slice(from, to).replace(/\s+/g, " ").trim();
    matches.push({ entryId: entry.id, role, snippet });
  }
  if (matches.length === 0) {
    return { ...result, text: `No matches in ${history.length} omitted message entries.` };
  }
  const heading = `Returned ${matches.length} match${matches.length === 1 ? "" : "es"} from ${history.length} omitted message entries.`;
  const lines = matches.map((match) => `[${match.entryId}] ${match.role}: ${match.snippet}`);
  return {
    ...result,
    text: clip([heading, ...lines].join("\n"), charBudget),
    returnedMatches: matches.length,
  };
}
