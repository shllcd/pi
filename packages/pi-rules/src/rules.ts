import { isAbsolute, relative, resolve, sep } from "node:path";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { minimatch } from "minimatch";

export interface Rule {
  readonly kind: "code" | "tool";
  readonly tools: readonly string[];
  readonly paths: readonly string[];
  readonly regex: RegExp | undefined;
  readonly mode: "block" | "warn";
  readonly body: string;
}
export type RuleCandidate =
  | { readonly kind: "code"; readonly path: string; readonly text: string }
  | { readonly kind: "tool"; readonly tool: string; readonly text: string };

export interface RuleEvaluation {
  readonly blocked: readonly Rule[];
  readonly warnings: readonly Rule[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePatterns(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const patterns: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) return undefined;
    patterns.push(item.trim().replace(/^\.\//, ""));
  }
  return patterns;
}

function normalizeToolTargets(value: unknown): string[] | undefined {
  const targets = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
  if (!targets || targets.length === 0) return undefined;
  const tools: string[] = [];
  for (const item of targets) {
    if (typeof item !== "string") return undefined;
    const target = item.trim();
    if (!target.startsWith("tool:")) return undefined;
    const tool = target.slice("tool:".length).trim();
    if (tool.length === 0) return undefined;
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

function compileRegex(value: unknown): RegExp | undefined {
  if (!isRecord(value) || value.type !== "regex" || typeof value.pattern !== "string" || value.pattern.length === 0) return undefined;
  const flags = value.flags === undefined ? "" : typeof value.flags === "string" ? value.flags : undefined;
  if (flags === undefined || flags.includes("g") || flags.includes("y")) return undefined;
  try {
    return new RegExp(value.pattern, flags);
  } catch {
    return undefined;
  }
}

export function parseRule(content: string): Rule | undefined {
  let parsed: { frontmatter: unknown; body: string };
  try {
    parsed = parseFrontmatter(content);
  } catch {
    return undefined;
  }
  const frontmatter = parsed.frontmatter;
  if (!isRecord(frontmatter)) return undefined;
  const target = frontmatter.target;
  const mode = frontmatter.mode;
  if (mode !== "block" && mode !== "warn") return undefined;
  let kind: Rule["kind"];
  let tools: readonly string[] = [];
  let paths: readonly string[] = [];
  if (target === "code") {
    const normalizedPaths = normalizePatterns(frontmatter.paths);
    if (normalizedPaths === undefined) return undefined;
    kind = "code";
    paths = normalizedPaths;
  } else {
    const normalizedTools = normalizeToolTargets(target);
    if (normalizedTools === undefined || frontmatter.paths !== undefined) return undefined;
    kind = "tool";
    tools = normalizedTools;
  }
  const match = frontmatter.match;
  const regex = match === undefined ? undefined : compileRegex(match);
  if (match !== undefined && regex === undefined) return undefined;
  if (kind === "tool" && regex === undefined) return undefined;
  if (kind === "code" && regex === undefined && paths.length === 0) return undefined;
  const body = parsed.body.trim();
  if (body.length === 0) return undefined;
  return { kind, tools, paths, regex, mode, body };
}

export function relativeCodePath(cwd: string, filePath: string): string {
  const absolute = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  return relative(cwd, absolute).split(sep).join("/");
}

function matchesRule(rule: Rule, candidate: RuleCandidate): boolean {
  if (rule.kind !== candidate.kind) return false;
  if (candidate.kind === "code") {
    if (rule.paths.length > 0 && !rule.paths.some((pattern) => minimatch(candidate.path, pattern, { dot: true }))) return false;
    return rule.regex === undefined || rule.regex.test(candidate.text);
  }
  if (!rule.tools.includes(candidate.tool)) return false;
  return rule.regex !== undefined && rule.regex.test(candidate.text);
}

export function evaluateRules(rules: readonly Rule[], candidate: RuleCandidate): RuleEvaluation {
  const blocked: Rule[] = [];
  const warnings: Rule[] = [];
  for (const rule of rules) {
    if (!matchesRule(rule, candidate)) continue;
    if (rule.mode === "block") blocked.push(rule);
    else warnings.push(rule);
  }
  return { blocked, warnings };
}
