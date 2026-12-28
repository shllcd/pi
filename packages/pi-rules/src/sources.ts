import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

import { CONFIG_DIR_NAME, DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { minimatch } from "minimatch";

import { parseRule, type Rule } from "./rules.ts";

export interface LoadRulesOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly projectTrusted: boolean;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markdownFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  try {
    if (!statSync(directory).isDirectory()) return [];
  } catch {
    return [];
  }
  const files: string[] = [];
  const visit = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true, encoding: "utf8" });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        visit(path);
      } else if (entry.name.endsWith(".md")) {
        files.push(path);
      }
    }
  };
  visit(directory);
  return files;
}

function normalizeManifestPattern(pattern: string): string {
  return pattern.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function manifestRuleFiles(root: string, entries: readonly unknown[]): string[] {
  const includes: string[] = [];
  const excludes: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim().length === 0) continue;
    const trimmed = entry.trim();
    if (trimmed.startsWith("!")) excludes.push(normalizeManifestPattern(trimmed.slice(1)));
    else includes.push(normalizeManifestPattern(trimmed));
  }
  const selected = new Set<string>();
  for (const pattern of includes) {
    if (pattern.length === 0) continue;
    const resolved = resolve(root, pattern);
    if (existsSync(resolved)) {
      try {
        const stats = statSync(resolved);
        if (stats.isDirectory()) {
          for (const file of markdownFiles(resolved)) selected.add(file);
          continue;
        }
        if (stats.isFile() && pattern.endsWith(".md")) {
          selected.add(resolved);
          continue;
        }
      } catch {
        continue;
      }
    }
    for (const file of markdownFiles(root)) {
      const relativePath = toPosix(relative(root, file));
      if (minimatch(relativePath, pattern, { dot: true })) selected.add(file);
    }
  }
  return [...selected]
    .filter((file) => {
      const relativePath = toPosix(relative(root, file));
      for (const pattern of excludes) {
        if (pattern.length === 0) continue;
        const resolved = resolve(root, pattern);
        if (existsSync(resolved)) {
          try {
            const stats = statSync(resolved);
            if (stats.isDirectory() && (file === resolved || file.startsWith(`${resolved}${sep}`))) return false;
            if (stats.isFile() && resolve(file) === resolved) return false;
          } catch {
            continue;
          }
        }
        if (minimatch(relativePath, pattern, { dot: true })) return false;
      }
      return true;
    })
    .sort();
}

function readPackageManifest(root: string): Record<string, unknown> | undefined {
  const manifestPath = join(root, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    return isRecord(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

function packageRuleFiles(root: string): string[] {
  const manifest = readPackageManifest(root);
  if (manifest && isRecord(manifest.pi) && Array.isArray(manifest.pi.rules)) {
    return manifestRuleFiles(root, manifest.pi.rules);
  }
  return markdownFiles(join(root, "rules"));
}

function dependencyPackageRoots(root: string): string[] {
  const manifest = readPackageManifest(root);
  if (!manifest || !isRecord(manifest.dependencies)) return [];
  const requireFromRoot = createRequire(join(root, "package.json"));
  const roots: string[] = [];
  for (const name of Object.keys(manifest.dependencies).sort()) {
    let manifestPath: string | undefined;
    try {
      manifestPath = requireFromRoot.resolve(`${name}/package.json`);
    } catch {
      try {
        let current = dirname(requireFromRoot.resolve(name));
        while (manifestPath === undefined) {
          const candidate = join(current, "package.json");
          if (existsSync(candidate)) manifestPath = candidate;
          else {
            const parent = dirname(current);
            if (parent === current) break;
            current = parent;
          }
        }
      } catch {
        continue;
      }
    }
    if (!manifestPath) continue;
    const dependencyRoot = dirname(manifestPath);
    const dependencyManifest = readPackageManifest(dependencyRoot);
    if (!dependencyManifest || !isRecord(dependencyManifest.pi)) continue;
    roots.push(dependencyRoot);
  }
  return roots;
}

function configuredPackageRoots(cwd: string, agentDir: string, projectTrusted: boolean): string[] {
  try {
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
    const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
    const queue: string[] = [];
    for (const pkg of packageManager.listConfiguredPackages()) {
      if (!pkg.installedPath) continue;
      queue.push(resolve(pkg.installedPath));
    }
    const roots = new Set<string>();
    while (queue.length > 0) {
      const root = queue.shift();
      if (!root || roots.has(root)) continue;
      roots.add(root);
      for (const dependencyRoot of dependencyPackageRoots(root)) {
        const resolved = resolve(dependencyRoot);
        if (!roots.has(resolved)) queue.push(resolved);
      }
    }
    return [...roots].sort();
  } catch {
    return [];
  }
}

export function loadRules(options: LoadRulesOptions): Rule[] {
  const files: string[] = [];
  if (options.projectTrusted) files.push(...markdownFiles(join(options.cwd, CONFIG_DIR_NAME, "rules")));
  files.push(...markdownFiles(join(options.agentDir, "rules")));
  for (const root of configuredPackageRoots(options.cwd, options.agentDir, options.projectTrusted)) {
    files.push(...packageRuleFiles(root));
  }
  const seen = new Set<string>();
  const rules: Rule[] = [];
  for (const file of files) {
    const path = resolve(file);
    if (seen.has(path)) continue;
    seen.add(path);
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const rule = parseRule(content);
    if (rule) rules.push(rule);
  }
  return rules;
}
