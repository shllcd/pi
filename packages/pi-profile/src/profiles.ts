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

export function saveSelectedProfile(agentDir: string, name: string | null): string | undefined {
  const path = join(agentDir, "settings.json");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  let parsed: unknown = {};
  if (text !== "") {
    try {
      parsed = JSON.parse(stripBom(text));
    } catch (error) {
      return `${path}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (!isRecord(parsed)) return `${path}: expected a JSON object`;
  if (name !== null && (!isRecord(parsed.profiles) || !(name in parsed.profiles))) {
    return `${path}: profile "${name}" is not defined`;
  }
  const updated = { ...parsed };
  if (name === null || name === DEFAULT_PROFILE_NAME) {
    delete updated.profile;
  } else {
    updated.profile = name;
  }
  const indent = /^([ \t]+)\S/m.exec(text)?.[1] ?? "  ";
  writeFileSync(path, `${JSON.stringify(updated, null, indent)}\n`);
  return undefined;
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
