import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { requestAgentList, watchAgents, type AgentSummary } from "@shllcd/pi-agents/api";
import { requestProcessList, watchProcesses, type ProcessSummary } from "@shllcd/pi-bash/api";

import { openAgentConversation, openProcessConversation } from "./conversations.ts";
import { Navigator } from "./navigation.ts";

function installNuRenderer(pi: ExtensionAPI): void {
  pi.registerToolRenderer((toolName, next) => {
    if (toolName !== "nu") return next();
    const base = next() ?? {};
    return {
      ...base,
      renderCall: (args, theme, context) => {
        const text = (base.renderCall?.(args, theme, context) ?? new Text("", 0, 0)) as Text;
        const nuArgs = args as { command?: unknown; timeout?: unknown };
        const command = typeof nuArgs.command === "string" ? nuArgs.command : "...";
        const timeout = typeof nuArgs.timeout === "number" ? theme.fg("muted", ` (timeout ${nuArgs.timeout}s)`) : "";
        text.setText(theme.fg("toolTitle", theme.bold(`nu> ${command}`)) + timeout);
        return text;
      },
    };
  });
}

export default function fleetExtension(pi: ExtensionAPI): void {
  let agents: readonly AgentSummary[] = [];
  let processes: readonly ProcessSummary[] = [];
  const navigation = new Navigator({
    listAgents: () => agents,
    listProcesses: () => processes,
    openConversation: (agentId) => {
      const summary = agents.find((agent) => agent.id === agentId);
      return summary === undefined ? undefined : openAgentConversation(pi, summary);
    },
    openProcess: (processId) => openProcessConversation(pi, processId),
    hideThinkingBlock: () => pi.getSettings().hideThinkingBlock ?? false,
  });

  watchAgents(pi, (next) => {
    agents = next;
    navigation.refresh();
  });

  watchProcesses(pi, (next) => {
    processes = next;
    navigation.refresh();
  });

  function requestLists(): void {
    const nextAgents = requestAgentList(pi);
    if (nextAgents !== undefined) agents = nextAgents;
    const nextProcesses = requestProcessList(pi);
    if (nextProcesses !== undefined) processes = nextProcesses;
    navigation.refresh();
  }

  pi.registerCommand("agents", {
    description: "Browse agents and background processes",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Agent and process navigation requires interactive mode.", "info");
        return;
      }
      await navigation.show(ctx.ui);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    navigation.attach(ctx);
    requestLists();
  });

  pi.on("session_tree", async (_event, ctx) => {
    navigation.attach(ctx);
    requestLists();
  });

  pi.on("session_shutdown", async () => {
    navigation.detach();
  });

  installNuRenderer(pi);
}
