import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vpPath = join(root, "node_modules", ".bin", process.platform === "win32" ? "vp.cmd" : "vp");

if (existsSync(vpPath)) {
  const result = spawnSync(vpPath, ["config", "--no-agent"], {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  process.exit(result.status ?? 1);
}

function sectionLines(text, header) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `${header}:` && !line.startsWith(" "));
  if (start < 0) return [];
  const result = [];
  for (const line of lines.slice(start + 1)) {
    if (line.length > 0 && !line.startsWith(" ")) break;
    if (line.trim().length > 0) result.push(line);
  }
  return result;
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const workspaceText = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
const packagePatterns = sectionLines(workspaceText, "packages")
  .map((line) => unquote(line.trim().replace(/^-\s*/, "")))
  .filter((line) => line.length > 0);
const catalog = new Map();
for (const line of sectionLines(workspaceText, "catalog")) {
  const separator = line.indexOf(":");
  if (separator < 0) continue;
  catalog.set(unquote(line.slice(0, separator)), unquote(line.slice(separator + 1)));
}

const packageDirs = new Set();
for (const pattern of packagePatterns) {
  const base = join(root, pattern.replace(/\/\*$/, ""));
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(base, entry.name);
    if (existsSync(join(directory, "package.json"))) packageDirs.add(directory);
  }
}

const packages = [...packageDirs]
  .sort((left, right) => left.localeCompare(right))
  .map((directory) => ({
    directory,
    manifest: JSON.parse(readFileSync(join(directory, "package.json"), "utf8")),
  }));

const specs = new Map();
for (const { manifest } of packages) {
  const dependencies = manifest.dependencies;
  if (!dependencies || typeof dependencies !== "object") continue;
  for (const [name, rawSpec] of Object.entries(dependencies)) {
    if (typeof rawSpec !== "string" || rawSpec.startsWith("workspace:")) continue;
    let spec = rawSpec;
    if (rawSpec === "catalog:") {
      spec = catalog.get(name);
      if (!spec) throw new Error(`Missing catalog entry for ${name}`);
    } else if (rawSpec.startsWith("catalog:")) {
      throw new Error(`Unsupported catalog reference for ${name}: ${rawSpec}`);
    }
    const existing = specs.get(name);
    if (existing && existing !== spec) throw new Error(`Conflicting dependency specs for ${name}`);
    specs.set(name, spec);
  }
}

if (specs.size > 0) {
  const installArgs = [
    "install",
    "--no-save",
    "--package-lock=false",
    "--ignore-scripts",
    "--legacy-peer-deps",
    "--no-audit",
    "--no-fund",
    ...[...specs].map(([name, spec]) => `${name}@${spec}`),
  ];
  const npmCli = process.env.npm_execpath;
  const result =
    npmCli && existsSync(npmCli)
      ? spawnSync(process.execPath, [npmCli, ...installArgs], { cwd: root, stdio: "inherit" })
      : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", installArgs, {
          cwd: root,
          stdio: "inherit",
          shell: process.platform === "win32",
        });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const scopeDir = join(root, "node_modules", "@shllcd");
mkdirSync(scopeDir, { recursive: true });
for (const { directory, manifest } of packages) {
  if (typeof manifest.name !== "string" || !manifest.name.startsWith("@shllcd/")) {
    throw new Error(`Workspace package has unexpected name: ${manifest.name}`);
  }
  const linkPath = join(scopeDir, manifest.name.slice("@shllcd/".length));
  rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(directory, linkPath, process.platform === "win32" ? "junction" : "dir");
}
