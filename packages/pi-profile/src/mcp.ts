import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_DIR_NAME, type LoadedMcpConfig, type McpServerConfig, type McpServerEntry } from "@earendil-works/pi-coding-agent";
import { isMcpServerOverride, mcpNamespace, validateMcpServerConfig as validateMcpServerFields } from "@earendil-works/pi-mcp";

import { resolveToggle } from "./profiles.ts";

const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];
const EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

interface ConfigState {
  servers: Map<string, McpServerEntry>;
  errors: string[];
  autoEnableCodemode?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function resolveExposure(value: unknown): unknown {
  return value === "codemode-deferred" ? "codemode" : value;
}

function withResolvedExposures(value: Record<string, unknown>): Record<string, unknown> {
  const resolved = { ...value };
  if (resolved.exposure !== undefined) resolved.exposure = resolveExposure(resolved.exposure);
  if (isRecord(resolved.toolExposure)) {
    resolved.toolExposure = Object.fromEntries(
      Object.entries(resolved.toolExposure).map(([tool, exposure]) => [tool, resolveExposure(exposure)]),
    );
  }
  return resolved;
}

function checkExposures(entry: Record<string, unknown>): string | undefined {
  if (entry.exposure !== undefined && (typeof entry.exposure !== "string" || !EXPOSURES.has(entry.exposure))) {
    return 'exposure must be one of "codemode", "deferred", "direct", "hidden"';
  }
  if (entry.toolExposure !== undefined) {
    if (!isRecord(entry.toolExposure)) return "toolExposure must map tool names to exposures";
    for (const value of Object.values(entry.toolExposure)) {
      if (typeof value !== "string" || !EXPOSURES.has(value)) {
        return 'toolExposure entries must be one of "codemode", "deferred", "direct", "hidden"';
      }
    }
  }
  return undefined;
}

function checkAuth(entry: Record<string, unknown>): string | undefined {
  if (entry.auth === undefined) return undefined;
  if (!isRecord(entry.auth) || typeof entry.auth.provider !== "string" || entry.auth.provider === "") {
    return "auth.provider must be a provider name";
  }
  if (typeof entry.url !== "string") return undefined;
  const parsed = new URL(entry.url);
  if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.includes(parsed.hostname)) {
    return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
  }
  return undefined;
}

function validateConfig(name: string, raw: unknown): McpServerConfig | string {
  const normalized = isRecord(raw) ? withResolvedExposures(raw) : raw;
  const result = validateMcpServerFields(name, normalized, {
    checkMetadataDocumentCallback: (callbackUrl) =>
      callbackUrl === undefined || (new URL(callbackUrl).hostname !== "[::1]" && new URL(callbackUrl).pathname === "/callback")
        ? undefined
        : 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback',
  });
  if (result.kind === "invalid") return result.error;
  const config = result.config as Record<string, unknown>;
  const exposureError = checkExposures(config);
  if (exposureError) return `server "${name}": ${exposureError}`;
  if (result.kind === "http") {
    const authError = checkAuth(config);
    if (authError) return `server "${name}": ${authError}`;
  }
  return result.config as McpServerConfig;
}

function readConfigFile(path: string, scope: "global" | "project", state: ConfigState): void {
  if (!existsSync(path)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(readFileSync(path, "utf8")));
  } catch (error) {
    state.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    state.errors.push(`${path}: expected an object with an "mcpServers" object`);
    return;
  }
  if (typeof parsed.autoEnableCodemode === "boolean") {
    state.autoEnableCodemode = parsed.autoEnableCodemode;
  } else if (parsed.autoEnableCodemode !== undefined) {
    state.errors.push(`${path}: autoEnableCodemode must be a boolean`);
  }
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (scope === "project" && isRecord(value) && isMcpServerOverride(value)) {
      const base = state.servers.get(name);
      const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.includes(key));
      if (!base) {
        state.errors.push(`${path}: server "${name}" needs "command" or "url", or a global server to override`);
      } else if (extra.length > 0) {
        state.errors.push(`${path}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(", ")}`);
      } else {
        const config = validateConfig(name, { ...base.config, ...value });
        if (typeof config === "string") {
          state.errors.push(`${path}: ${config}`);
        } else {
          state.servers.set(name, { ...base, config, override: path });
        }
      }
      continue;
    }
    const config = validateConfig(name, value);
    if (typeof config === "string") {
      state.errors.push(`${path}: ${config}`);
      continue;
    }
    const clash = [...state.servers.keys()].find((other) => other !== name && mcpNamespace(other) === mcpNamespace(name));
    if (clash) {
      state.errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
      continue;
    }
    if (scope === "project" && "url" in config && config.auth) {
      state.errors.push(`${path}: server "${name}": auth is only allowed in the global mcp.json`);
      continue;
    }
    state.servers.set(name, { name, config, source: path, scope });
  }
}

export function loadProfiledMcpConfig(options: {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
  mcpModifiers: readonly string[];
}): LoadedMcpConfig {
  const state: ConfigState = { servers: new Map(), errors: [] };
  readConfigFile(join(options.agentDir, "mcp.json"), "global", state);
  const projectConfig = options.projectTrusted ? join(options.cwd, CONFIG_DIR_NAME, "mcp.json") : undefined;
  if (projectConfig) readConfigFile(projectConfig, "project", state);

  const servers: McpServerEntry[] = [];
  for (const entry of state.servers.values()) {
    const baseEnabled = entry.config.enabled !== false;
    const resolved = resolveToggle(baseEnabled, entry.name, options.mcpModifiers);
    if (!resolved.enabled) {
      if (!resolved.touched) servers.push(entry);
      continue;
    }
    if (entry.config.enabled === false) {
      const { enabled: _enabled, ...config } = entry.config;
      servers.push({ ...entry, config: config as McpServerConfig });
    } else {
      servers.push(entry);
    }
  }

  return {
    servers,
    ...(state.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: state.autoEnableCodemode }),
    errors: state.errors,
    ...(projectConfig ? { projectConfig } : {}),
  };
}
