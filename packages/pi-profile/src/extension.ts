import {
  AgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DynamicBorder,
  getAgentDir,
  keyText,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Container, fuzzyFilter, getSelectPageIndex, Input, Spacer, Text, type Component } from "@earendil-works/pi-tui";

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

  const applySelectedProfile = (name: string | null): void => {
    activeName = name;
    activeProfile = profileDefinition(profiles, name);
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
  };

  const showProfileInfo = (ctx: ExtensionCommandContext): void => {
    const names = [DEFAULT_PROFILE_NAME, ...profiles.keys()];
    const configNote = config.error ? `\nConfig error: ${config.error}` : "";
    ctx.ui.notify(`Active profile: ${activeName ?? DEFAULT_PROFILE_NAME}\nAvailable: ${names.join(", ")}${configNote}`, "info");
  };

  const openProfileSettings = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (ctx.mode !== "tui") {
      showProfileInfo(ctx);
      return;
    }
    const currentName = activeName ?? DEFAULT_PROFILE_NAME;
    const savedName = config.selectedProfile ?? DEFAULT_PROFILE_NAME;
    const otherNames = [DEFAULT_PROFILE_NAME, ...profiles.keys()].filter((name) => name !== currentName && name !== savedName).sort();
    const allNames = [...new Set([currentName, savedName, ...otherNames])];
    const labelKey = (key: string) =>
      key
        .split("/")
        .map((sequence) =>
          sequence
            .split("+")
            .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
            .join("+"),
        )
        .join("/");
    const hint = `  ${labelKey(keyText("tui.select.confirm"))} to select · ${labelKey(keyText("app.models.save"))} to set as default · ${labelKey(keyText("tui.select.cancel"))} to cancel`;
    const choice = await ctx.ui.custom<{ action: "select" | "save"; name: string } | undefined>((tui, theme, keybindings, done) => {
      const maxVisible = 10;
      const searchInput = new Input();
      const listContainer = new Container();
      let filteredNames = [...allNames];
      let selectedIndex = 0;
      let errorMessage = "";
      const updateList = () => {
        listContainer.clear();
        const startIndex = Math.max(0, Math.min(selectedIndex - Math.floor(maxVisible / 2), filteredNames.length - maxVisible));
        const endIndex = Math.min(startIndex + maxVisible, filteredNames.length);
        for (let index = startIndex; index < endIndex; index++) {
          const name = filteredNames[index];
          if (name === undefined) continue;
          const isSelected = index === selectedIndex;
          const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
          const currentMarker = name === currentName ? theme.fg("accent", "✓ ") : "  ";
          const nameText = isSelected ? theme.fg("accent", name) : name;
          const defaultBadge = name === savedName ? theme.fg("muted", " · default") : "";
          listContainer.addChild(new Text(`${cursor}${currentMarker}${nameText}${defaultBadge}`, 0, 0));
        }
        if (startIndex > 0 || endIndex < filteredNames.length) {
          listContainer.addChild(new Text(theme.fg("muted", `  (${selectedIndex + 1}/${filteredNames.length})`), 0, 0));
        }
        if (filteredNames.length === 0) {
          listContainer.addChild(new Text(theme.fg("muted", "  No matching profiles"), 0, 0));
        }
        if (errorMessage) {
          listContainer.addChild(new Spacer(1));
          listContainer.addChild(new Text(theme.fg("error", `  ${errorMessage}`), 0, 0));
        }
      };
      const selectName = (action: "select" | "save") => {
        const name = filteredNames[selectedIndex];
        if (name === undefined) return;
        if (action === "save") {
          const result = saveSelectedProfile(agentDir, name === DEFAULT_PROFILE_NAME ? null : name);
          if ("error" in result) {
            errorMessage = result.error;
            updateList();
            tui.requestRender();
            return;
          }
        }
        done({ action, name });
      };
      const filterNames = (query: string) => {
        const previousName = filteredNames[selectedIndex];
        filteredNames = query ? fuzzyFilter(allNames, query, (name) => name) : [...allNames];
        const previousIndex = previousName === undefined ? -1 : filteredNames.indexOf(previousName);
        selectedIndex = query ? 0 : Math.max(0, Math.min(previousIndex >= 0 ? previousIndex : selectedIndex, filteredNames.length - 1));
        errorMessage = "";
        updateList();
      };
      searchInput.onSubmit = () => selectName("select");
      const container = new Container();
      container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
      container.addChild(new Spacer(1));
      container.addChild(new Text("Profile", 0, 0));
      if (config.error) container.addChild(new Text(theme.fg("error", config.error), 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(searchInput);
      container.addChild(new Spacer(1));
      container.addChild(listContainer);
      container.addChild(new Spacer(1));
      container.addChild(new Text(theme.fg("dim", hint), 0, 0));
      container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
      updateList();
      let focused = false;
      const component: Component & { capturesViewportInput: boolean; focused: boolean } = {
        capturesViewportInput: true,
        get focused() {
          return focused;
        },
        set focused(value: boolean) {
          focused = value;
          searchInput.focused = value;
        },
        render(width: number) {
          return container.render(width);
        },
        invalidate() {
          container.invalidate();
        },
        handleInput(data: string) {
          const pageIndex = getSelectPageIndex(keybindings, data, selectedIndex, filteredNames.length, maxVisible);
          if (keybindings.matches(data, "tui.select.up")) {
            if (filteredNames.length === 0) return;
            selectedIndex = selectedIndex === 0 ? filteredNames.length - 1 : selectedIndex - 1;
            errorMessage = "";
            updateList();
          } else if (keybindings.matches(data, "tui.select.down")) {
            if (filteredNames.length === 0) return;
            selectedIndex = selectedIndex === filteredNames.length - 1 ? 0 : selectedIndex + 1;
            errorMessage = "";
            updateList();
          } else if (pageIndex !== undefined) {
            if (filteredNames.length === 0) return;
            selectedIndex = pageIndex;
            errorMessage = "";
            updateList();
          } else if (keybindings.matches(data, "tui.select.confirm")) {
            selectName("select");
          } else if (keybindings.matches(data, "tui.select.cancel")) {
            done(undefined);
          } else if (keybindings.matches(data, "app.models.save")) {
            selectName("save");
          } else {
            const previousQuery = searchInput.getValue();
            searchInput.handleInput(data);
            const query = searchInput.getValue();
            if (query !== previousQuery) filterNames(query);
          }
          tui.requestRender();
        },
      };
      return component;
    });
    if (!choice) return;
    const name = choice.name === DEFAULT_PROFILE_NAME ? null : choice.name;
    pi.appendEntry(PROFILE_STATE_ENTRY, { profile: name });
    applySelectedProfile(name);
    await ctx.reload();
  };

  pi.registerCommand("profile", {
    description: "Show or switch the active resource profile",
    getArgumentCompletions: (prefix: string) => {
      const names = [DEFAULT_PROFILE_NAME, ...profiles.keys()];
      return names.filter((name) => name.startsWith(prefix.trim())).map((name) => ({ value: name, label: name }));
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const requested = args.trim();
      if (requested === "") {
        await openProfileSettings(ctx);
        return;
      }
      const name = requested === DEFAULT_PROFILE_NAME ? null : requested;
      if (name !== null && !profiles.has(name)) {
        const names = [DEFAULT_PROFILE_NAME, ...profiles.keys()];
        ctx.ui.notify(`Unknown profile "${requested}". Available: ${names.join(", ")}`, "error");
        return;
      }
      pi.appendEntry(PROFILE_STATE_ENTRY, { profile: name });
      await ctx.reload();
    },
  });

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    const entries = ctx.sessionManager.getBranch();
    const sessionProfile = readActiveProfileName(entries, profiles);
    const storedBase = readBaseTools(entries);
    if (storedBase === undefined) {
      baseTools = [...pi.getActiveTools()];
      pi.appendEntry(PROFILE_BASE_TOOLS_ENTRY, { tools: baseTools });
    } else {
      baseTools = [...storedBase];
    }
    applySelectedProfile(sessionProfile === undefined ? config.selectedProfile : sessionProfile);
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
