import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface ProfileDefinition {
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly mcp: readonly string[];
}

export interface ProfilesConfig {
  readonly profiles: ReadonlyMap<string, ProfileDefinition>;
  readonly selectedProfile: string | null;
  readonly error?: string;
}

export const DEFAULT_PROFILE_NAME = "default";
export const PROFILE_STATE_ENTRY = "pi-profile-state";
export const PROFILE_BASE_TOOLS_ENTRY = "pi-profile-base-tools";

const EMPTY_PROFILE: ProfileDefinition = { tools: [], skills: [], mcp: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function loadProfiles(agentDir: string): ProfilesConfig {
  const path = join(agentDir, "settings.json");
  if (!existsSync(path)) return { profiles: new Map(), selectedProfile: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(readFileSync(path, "utf8")));
  } catch (error) {
    return {
      profiles: new Map(),
      selectedProfile: null,
      error: `${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isRecord(parsed)) return { profiles: new Map(), selectedProfile: null };
  if (parsed.profiles !== undefined && !isRecord(parsed.profiles)) {
    return { profiles: new Map(), selectedProfile: null, error: `${path}: "profiles" must be an object` };
  }
  const profiles = new Map<string, ProfileDefinition>();
  if (isRecord(parsed.profiles)) {
    for (const [name, value] of Object.entries(parsed.profiles)) {
      if (name === DEFAULT_PROFILE_NAME || !isRecord(value)) continue;
      profiles.set(name, {
        tools: stringList(value.tools),
        skills: stringList(value.skills),
        mcp: stringList(value.mcp),
      });
    }
  }
  const selectedProfile =
    typeof parsed.profile === "string" && parsed.profile !== DEFAULT_PROFILE_NAME && profiles.has(parsed.profile) ? parsed.profile : null;
  return { profiles, selectedProfile };
}

interface JsonMemberSpan {
  readonly key: string;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly valueEnd: number;
}

interface JsonObjectScan {
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly members: readonly JsonMemberSpan[];
}

interface LineBounds {
  readonly start: number;
  readonly end: number;
  readonly next: number;
}

function isJsonWhitespace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function skipJsonWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && isJsonWhitespace(text[index])) index++;
  return index;
}

function scanJsonStringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === '"') return index + 1;
    index++;
  }
  throw new Error("Unterminated JSON string");
}

function scanJsonValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return scanJsonStringEnd(text, start);
  if (first === "{" || first === "[") {
    let depth = 0;
    let index = start;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        index = scanJsonStringEnd(text, index);
        continue;
      }
      if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") {
        depth--;
        if (depth === 0) return index + 1;
      }
      index++;
    }
    throw new Error("Unterminated JSON value");
  }
  let index = start;
  while (index < text.length && !isJsonWhitespace(text[index]) && text[index] !== "," && text[index] !== "}" && text[index] !== "]") {
    index++;
  }
  return index;
}

function scanTopLevelObject(text: string): JsonObjectScan {
  let index = skipJsonWhitespace(text, 0);
  if (text[index] !== "{") throw new Error("Expected a JSON object");
  const openBrace = index;
  index = skipJsonWhitespace(text, index + 1);
  const members: JsonMemberSpan[] = [];
  if (text[index] === "}") return { openBrace, closeBrace: index, members };
  while (index < text.length) {
    if (text[index] !== '"') throw new Error("Expected a property name");
    const keyStart = index;
    const keyEnd = scanJsonStringEnd(text, index);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    index = skipJsonWhitespace(text, keyEnd);
    if (text[index] !== ":") throw new Error("Expected ':' after property name");
    index = skipJsonWhitespace(text, index + 1);
    const valueStart = index;
    const valueEnd = scanJsonValueEnd(text, valueStart);
    members.push({ key, keyStart, keyEnd, valueStart, valueEnd });
    index = skipJsonWhitespace(text, valueEnd);
    if (text[index] === ",") {
      index = skipJsonWhitespace(text, index + 1);
      continue;
    }
    if (text[index] === "}") return { openBrace, closeBrace: index, members };
    throw new Error("Expected ',' or '}' in JSON object");
  }
  throw new Error("Unterminated JSON object");
}

function lineBounds(text: string, index: number): LineBounds {
  let start = index;
  while (start > 0 && text[start - 1] !== "\n" && text[start - 1] !== "\r") start--;
  let end = index;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
  let next = end;
  if (text[next] === "\r" && text[next + 1] === "\n") next += 2;
  else if (text[next] === "\n" || text[next] === "\r") next += 1;
  return { start, end, next };
}

function lineIndent(text: string, index: number): string | undefined {
  const prefix = text.slice(lineBounds(text, index).start, index);
  return /^[ \t]*$/.test(prefix) ? prefix : undefined;
}

function removeJsonProperty(text: string, scan: JsonObjectScan, index: number): string {
  const member = scan.members[index];
  if (!member) return text;
  if (scan.members.length === 1) {
    const bounds = lineBounds(text, member.keyStart);
    const prefix = text.slice(bounds.start, member.keyStart);
    const tail = text.slice(member.valueEnd, bounds.end);
    if (bounds.next > bounds.end && /^[ \t]*$/.test(prefix) && /^[ \t]*$/.test(tail)) {
      return text.slice(0, bounds.start) + text.slice(bounds.next);
    }
    return text.slice(0, member.keyStart) + text.slice(member.valueEnd);
  }
  if (index === scan.members.length - 1) {
    const previous = scan.members[index - 1];
    if (!previous) return text;
    return text.slice(0, previous.valueEnd) + text.slice(member.valueEnd);
  }
  const next = scan.members[index + 1];
  if (!next) return text;
  const bounds = lineBounds(text, member.keyStart);
  const nextBounds = lineBounds(text, next.keyStart);
  const prefix = text.slice(bounds.start, member.keyStart);
  const tail = text.slice(member.valueEnd, bounds.end);
  if (bounds.start !== nextBounds.start && bounds.next > bounds.end && /^[ \t]*$/.test(prefix) && /^[ \t]*,?[ \t]*$/.test(tail)) {
    return text.slice(0, bounds.start) + text.slice(bounds.next);
  }
  return text.slice(0, member.keyStart) + text.slice(next.keyStart);
}

function insertProfileProperty(text: string, scan: JsonObjectScan, name: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const first = scan.members[0];
  const colon = first ? text.slice(first.keyEnd, first.valueStart) : ": ";
  const insertion = `"profile"${colon}${JSON.stringify(name)}`;
  if (scan.members.length === 0) {
    if (text.slice(scan.openBrace + 1, scan.closeBrace).includes("\n")) {
      const closeLine = lineBounds(text, scan.closeBrace);
      const closePrefix = text.slice(closeLine.start, scan.closeBrace);
      if (closeLine.start > scan.openBrace && /^[ \t]*$/.test(closePrefix)) {
        const indent = `${closePrefix}  `;
        return text.slice(0, closeLine.start) + `${indent}${insertion}${eol}` + text.slice(closeLine.start);
      }
    }
    return text.slice(0, scan.openBrace + 1) + insertion + text.slice(scan.openBrace + 1);
  }
  const last = scan.members[scan.members.length - 1];
  if (!last) return text;
  if (text.slice(scan.openBrace + 1, first?.keyStart ?? scan.closeBrace).includes("\n")) {
    const indent = (first ? lineIndent(text, first.keyStart) : undefined) ?? "  ";
    return text.slice(0, last.valueEnd) + `,${eol}${indent}${insertion}` + text.slice(last.valueEnd);
  }
  const separator =
    first && scan.members.length > 1
      ? text.slice(first.valueEnd, scan.members[1]?.keyStart ?? first.valueEnd).replace(/^,/, "")
      : colon.includes(" ")
        ? " "
        : "";
  return text.slice(0, last.valueEnd) + `,${separator}${insertion}` + text.slice(last.valueEnd);
}

function updateProfileBody(body: string, name: string | null): string {
  if (name === null) {
    let updated = body;
    while (true) {
      const scan = scanTopLevelObject(updated);
      let index = -1;
      for (let memberIndex = scan.members.length - 1; memberIndex >= 0; memberIndex--) {
        if (scan.members[memberIndex]?.key === "profile") {
          index = memberIndex;
          break;
        }
      }
      if (index === -1) return updated;
      updated = removeJsonProperty(updated, scan, index);
    }
  }
  const scan = scanTopLevelObject(body);
  let index = -1;
  for (let memberIndex = scan.members.length - 1; memberIndex >= 0; memberIndex--) {
    if (scan.members[memberIndex]?.key === "profile") {
      index = memberIndex;
      break;
    }
  }
  if (index === -1) return insertProfileProperty(body, scan, name);
  const member = scan.members[index];
  if (!member) return body;
  const currentValue = JSON.parse(body.slice(member.valueStart, member.valueEnd)) as unknown;
  if (currentValue === name) return body;
  return body.slice(0, member.valueStart) + JSON.stringify(name) + body.slice(member.valueEnd);
}

function updateProfileText(text: string, name: string | null): string {
  const bom = text.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
  const body = bom ? text.slice(1) : text;
  return `${bom}${updateProfileBody(body, name)}`;
}

export function saveSelectedProfile(agentDir: string, name: string | null): { isWritten: boolean } | { error: string } {
  const path = join(agentDir, "settings.json");
  if (!existsSync(path)) {
    return name === null ? { isWritten: false } : { error: `${path}: profile "${name}" is not defined` };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let parsed: unknown = {};
  if (text !== "") {
    try {
      parsed = JSON.parse(stripBom(text));
    } catch (error) {
      return { error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!isRecord(parsed)) return { error: `${path}: expected a JSON object` };
  if (name !== null && (!isRecord(parsed.profiles) || !(name in parsed.profiles))) {
    return { error: `${path}: profile "${name}" is not defined` };
  }
  if (text === "") return { isWritten: false };
  try {
    const updated = updateProfileText(text, name === DEFAULT_PROFILE_NAME ? null : name);
    if (updated === text) return { isWritten: false };
    writeFileSync(path, updated, "utf8");
  } catch (error) {
    return { error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { isWritten: true };
}

export function emptyProfile(): ProfileDefinition {
  return EMPTY_PROFILE;
}

export function parseModifier(entry: string): { kind: "add" | "remove"; name: string } | undefined {
  if (!entry.startsWith("+") && !entry.startsWith("-")) return undefined;
  const name = entry.slice(1);
  if (name === "") return undefined;
  return { kind: entry.startsWith("+") ? "add" : "remove", name };
}

export function matchesSelector(name: string, pattern: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return name === pattern;
  const source = pattern
    .split(/([*?])/)
    .map((part) => {
      if (part === "*") return ".*";
      if (part === "?") return ".";
      return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`).test(name);
}

export function applyModifiers(base: readonly string[], entries: readonly string[], available: readonly string[] = base): string[] {
  const result = [...base];
  for (const entry of entries) {
    const modifier = parseModifier(entry);
    if (!modifier) continue;
    if (!modifier.name.includes("*") && !modifier.name.includes("?")) {
      const index = result.indexOf(modifier.name);
      if (modifier.kind === "add") {
        if (index === -1) result.push(modifier.name);
      } else if (index !== -1) {
        result.splice(index, 1);
      }
      continue;
    }
    if (modifier.kind === "remove") {
      for (let index = result.length - 1; index >= 0; index--) {
        if (matchesSelector(result[index], modifier.name)) result.splice(index, 1);
      }
      continue;
    }
    for (const name of available) {
      if (matchesSelector(name, modifier.name) && !result.includes(name)) result.push(name);
    }
  }
  return result;
}

export function resolveToggle(defaultEnabled: boolean, name: string, entries: readonly string[]): { enabled: boolean; touched: boolean } {
  let enabled = defaultEnabled;
  let touched = false;
  for (const entry of entries) {
    const modifier = parseModifier(entry);
    if (!modifier || !matchesSelector(name, modifier.name)) continue;
    enabled = modifier.kind === "add";
    touched = true;
  }
  return { enabled, touched };
}

export function isToolDisabled(name: string, entries: readonly string[]): boolean {
  return !resolveToggle(true, name, entries).enabled;
}

export function disabledSkillNames(skillNames: readonly string[], entries: readonly string[]): Set<string> {
  const enabled = new Set(applyModifiers(skillNames, entries, skillNames));
  return new Set(skillNames.filter((name) => !enabled.has(name)));
}

export function readActiveProfileName(
  entries: readonly SessionEntry[],
  profiles: ReadonlyMap<string, ProfileDefinition>,
): string | null | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== PROFILE_STATE_ENTRY || !isRecord(entry.data)) continue;
    if (entry.data.profile === null) return null;
    if (typeof entry.data.profile !== "string") continue;
    if (entry.data.profile === DEFAULT_PROFILE_NAME) return null;
    return profiles.has(entry.data.profile) ? entry.data.profile : null;
  }
  return undefined;
}

export function readBaseTools(entries: readonly SessionEntry[]): readonly string[] | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== PROFILE_BASE_TOOLS_ENTRY || !isRecord(entry.data)) continue;
    if (Array.isArray(entry.data.tools)) return stringList(entry.data.tools);
  }
  return undefined;
}

export function profileDefinition(profiles: ReadonlyMap<string, ProfileDefinition>, name: string | null): ProfileDefinition {
  if (name === null) return EMPTY_PROFILE;
  return profiles.get(name) ?? EMPTY_PROFILE;
}
