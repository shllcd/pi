import {
  AgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { loadMcpValidation, loadProfiledMcpConfig } from "./mcp.ts";
import {
  applyModifiers,
  DEFAULT_PROFILE_NAME,
  disabledSkillNames,
  emptyProfile,
  isToolDisabled,
  loadProfiles,
  PROFILE_BASE_TOOLS_ENTRY,
  PROFILE_STATE_ENTRY,
  profileDefinition,
  readActiveProfileName,
  readBaseTools,
  resolveToggle,
  saveSelectedProfile,
  type ProfileDefinition,
  type ProfilesConfig,
} from "./profiles.ts";
import { setDisabledSkillNames } from "./skills.ts";

const RUNTIME_HOOK_KEY = Symbol.for("@shllcd/pi-profile.runtime-hook");
const REPLACED_BUILTINS = new Set(["builtin:codemode", "builtin:tool-search", "builtin:mcp"]);

interface RuntimeHook {
  before?: (session: unknown) => void;
  after?: (session: unknown) => void;
}

interface AgentSessionPrototype {
  _buildRuntime(options: unknown): unknown;
  [RUNTIME_HOOK_KEY]?: RuntimeHook;
}

interface SessionWithExtensions {
  _resourceLoader?: {
    getExtensions?: () => { extensions?: { path?: unknown }[] };
  };
}

const agentSessionPrototype = AgentSession.prototype as unknown as AgentSessionPrototype;

function runtimeHook(): RuntimeHook {
  const existing = agentSessionPrototype[RUNTIME_HOOK_KEY];
  if (existing) return existing;
  const hook: RuntimeHook = {};
  agentSessionPrototype[RUNTIME_HOOK_KEY] = hook;
  const originalBuildRuntime = Object.getOwnPropertyDescriptor(agentSessionPrototype, "_buildRuntime")?.value as
    | ((this: unknown, options: unknown) => unknown)
    | undefined;
  if (!originalBuildRuntime) return hook;
  agentSessionPrototype._buildRuntime = function wrappedBuildRuntime(this: unknown, options: unknown): unknown {
    const current = agentSessionPrototype[RUNTIME_HOOK_KEY];
    current?.before?.(this);
    const result = originalBuildRuntime.call(this, options);
    current?.after?.(this);
    return result;
  };
  return hook;
}

function removeBuiltinExtensions(session: unknown): void {
  const extensions = (session as SessionWithExtensions)._resourceLoader?.getExtensions?.().extensions;
  if (!extensions) return;
  for (let index = extensions.length - 1; index >= 0; index--) {
    const path = extensions[index]?.path;
    if (typeof path === "string" && REPLACED_BUILTINS.has(path)) extensions.splice(index, 1);
  }
}

function filterToolContext(toolCtx: unknown, profile: ProfileDefinition): unknown {
  if (typeof toolCtx !== "object" || toolCtx === null || !("tools" in toolCtx)) return toolCtx;
  const tools = (toolCtx as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return toolCtx;
  const filtered = tools.filter((tool) => {
    if (typeof tool !== "object" || tool === null || !("name" in tool)) return true;
    const name = (tool as { name?: unknown }).name;
    return typeof name !== "string" || !isToolDisabled(name, profile.tools);
  });
  return Object.create(Object.getPrototypeOf(toolCtx), {
    ...Object.getOwnPropertyDescriptors(toolCtx),
    tools: { value: filtered, enumerable: true, configurable: true },
  });
}

function createWrappedPi(pi: ExtensionAPI, currentProfile: () => ProfileDefinition): ExtensionAPI {
  const wrapped = new Proxy(pi, {
    get(target, prop) {
      if (prop === "getAllTools") {
        return () => target.getAllTools().filter((tool) => !isToolDisabled(tool.name, currentProfile().tools));
      }
      if (prop === "getActiveTools") {
        return () => target.getActiveTools().filter((name) => !isToolDisabled(name, currentProfile().tools));
      }
      if (prop === "setActiveTools") {
        return (names: string[]) => target.setActiveTools(names.filter((name) => !isToolDisabled(name, currentProfile().tools)));
      }
      if (prop === "getMcpServers") {
        return () => target.getMcpServers().filter((server) => resolveToggle(true, server.name, currentProfile().mcp).enabled);
      }
      if (prop === "registerTool") {
        return (definition: ToolDefinition) => {
          if (definition.name !== "codemode") {
            target.registerTool(definition);
            return;
          }
          const codemode = definition as unknown as { execute: (...args: unknown[]) => unknown };
          target.registerTool({
            ...definition,
            execute: (toolCallId: unknown, args: unknown, signal: unknown, onUpdate: unknown, toolCtx: unknown) =>
              codemode.execute(toolCallId, args, signal, onUpdate, filterToolContext(toolCtx, currentProfile())),
          } as unknown as ToolDefinition);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return wrapped;
}

export default async function profileExtension(pi: ExtensionAPI): Promise<void> {
  const agentDir = getAgentDir();
  const config: ProfilesConfig = loadProfiles(agentDir);
  const profiles = config.profiles;
  const mcpValidation = process.argv.includes("--no-mcp") ? undefined : await loadMcpValidation();
  let activeName: string | null = null;
  let activeProfile: ProfileDefinition = emptyProfile();
  let baseTools: string[] = [];
  let lastAppliedTools: string[] = [];
  let disabledSkills = new Set<string>();

  setDisabledSkillNames([]);

  const wrappedPi = createWrappedPi(pi, () => activeProfile);

  pi.registerCommand("profile", {
    description: "Show or switch the active resource profile",
    getArgumentCompletions: (prefix: string) => {
      const names = [DEFAULT_PROFILE_NAME, ...profiles.keys()];
      return names.filter((name) => name.startsWith(prefix.trim())).map((name) => ({ value: name, label: name }));
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const requested = args.trim();
      if (requested === "") {
        const names = [DEFAULT_PROFILE_NAME, ...profiles.keys()];
        const configNote = config.error ? `\nConfig error: ${config.error}` : "";
        ctx.ui.notify(`Active profile: ${activeName ?? DEFAULT_PROFILE_NAME}\nAvailable: ${names.join(", ")}${configNote}`, "info");
        return;
      }
      if (requested === DEFAULT_PROFILE_NAME) {
        const error = saveSelectedProfile(agentDir, null);
        if (error) {
          ctx.ui.notify(error, "error");
          return;
        }
        pi.appendEntry(PROFILE_STATE_ENTRY, { profile: null });
        await ctx.reload();
        return;
      }
      if (!profiles.has(requested)) {
        const names = [DEFAULT_PROFILE_NAME, ...profiles.keys()];
        ctx.ui.notify(`Unknown profile "${requested}". Available: ${names.join(", ")}`, "error");
        return;
      }
      const error = saveSelectedProfile(agentDir, requested);
      if (error) {
        ctx.ui.notify(error, "error");
        return;
      }
      pi.appendEntry(PROFILE_STATE_ENTRY, { profile: requested });
      await ctx.reload();
    },
  });

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    const entries = ctx.sessionManager.getBranch();
    const sessionProfile = readActiveProfileName(entries, profiles);
    activeName = sessionProfile === undefined ? config.selectedProfile : sessionProfile;
    activeProfile = profileDefinition(profiles, activeName);

    const storedBase = readBaseTools(entries);
    if (storedBase === undefined) {
      baseTools = [...pi.getActiveTools()];
      pi.appendEntry(PROFILE_BASE_TOOLS_ENTRY, { tools: baseTools });
    } else {
      baseTools = [...storedBase];
    }

    pi.setActiveTools(
      applyModifiers(
        baseTools,
        activeProfile.tools,
        pi.getAllTools().map((tool) => tool.name),
      ),
    );
    lastAppliedTools = pi.getActiveTools();

    const allSkills = pi
      .getCommands()
      .filter((command) => command.source === "skill" && command.name.startsWith("skill:"))
      .map((command) => command.name.slice("skill:".length));
    disabledSkills = disabledSkillNames(allSkills, activeProfile.skills);
    setDisabledSkillNames(disabledSkills);
  });

  const hook = runtimeHook();
  hook.before = removeBuiltinExtensions;
  hook.after = () => {
    void createCodemodeExtension()(wrappedPi);
    void createToolSearchExtension()(wrappedPi);
    if (mcpValidation) {
      void createMcpExtension({
        loadConfig: (ctx: ExtensionContext) =>
          loadProfiledMcpConfig({
            agentDir,
            cwd: ctx.cwd,
            projectTrusted: ctx.isProjectTrusted(),
            mcpModifiers: activeProfile.mcp,
            mcpValidation,
          }),
      })(wrappedPi);
    }

    pi.on("before_agent_start", (event) => {
      const current = pi.getActiveTools();
      const additions = current.filter((name) => !lastAppliedTools.includes(name) && !baseTools.includes(name));
      if (additions.length > 0) {
        baseTools = [...baseTools, ...additions];
        pi.appendEntry(PROFILE_BASE_TOOLS_ENTRY, { tools: baseTools });
      }
      pi.setActiveTools(
        applyModifiers(
          baseTools,
          activeProfile.tools,
          pi.getAllTools().map((tool) => tool.name),
        ),
      );
      lastAppliedTools = pi.getActiveTools();
      event.systemPromptOptions.skills = (event.systemPromptOptions.skills ?? []).filter((skill) => !disabledSkills.has(skill.name));
    });

    pi.on("input", (event, ctx) => {
      const match = /^\/skill:([^\s]+)/.exec(event.text);
      if (!match || !disabledSkills.has(match[1])) return;
      ctx.ui.notify(`Skill "${match[1]}" is disabled by profile "${activeName ?? DEFAULT_PROFILE_NAME}".`, "warning");
      return { action: "handled" };
    });

    pi.on("tool_call", (event) => {
      if (!isToolDisabled(event.toolName, activeProfile.tools)) return;
      return { block: true, reason: `Tool "${event.toolName}" is not available.` };
    });
  };
}
