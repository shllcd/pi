import { existsSync } from "node:fs";

import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  SessionManager,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { requestAgentConversation, type AgentConversation, type AgentSummary, type ConversationMessage } from "@shllcd/pi-agents/api";
import { requestProcessLog, watchProcesses, type ProcessLog } from "@shllcd/pi-bash/api";

function builtinToolDefinition(name: string, cwd: string): ToolDefinition<any, any, any> | undefined {
  switch (name) {
    case "read":
      return createReadToolDefinition(cwd);
    case "bash":
      return createBashToolDefinition(cwd);
    case "edit":
      return createEditToolDefinition(cwd);
    case "write":
      return createWriteToolDefinition(cwd);
    case "grep":
      return createGrepToolDefinition(cwd);
    case "find":
      return createFindToolDefinition(cwd);
    case "ls":
      return createLsToolDefinition(cwd);
    case "powershell":
      return createPowerShellToolDefinition(cwd);
    default:
      return undefined;
  }
}

function openPersistedConversation(sessionFile: string): AgentConversation | undefined {
  try {
    const manager = SessionManager.open(sessionFile);
    const messages = manager
      .getBranch()
      .flatMap((entry) => (entry.type === "message" ? [entry.message as unknown as ConversationMessage] : []));
    const cwd = manager.getCwd();
    const definitions = new Map<string, ToolDefinition<any, any, any>>();
    return {
      messages: () => messages,
      subscribe: () => () => undefined,
      cwd: () => cwd,
      resolveTool: (name) => {
        const existing = definitions.get(name);
        if (existing !== undefined) return existing;
        const definition = builtinToolDefinition(name, cwd);
        if (definition !== undefined) definitions.set(name, definition);
        return definition;
      },
    };
  } catch {
    return undefined;
  }
}

export function openAgentConversation(pi: ExtensionAPI, summary: AgentSummary): AgentConversation | undefined {
  const live = requestAgentConversation(pi, summary.id);
  if (live !== undefined) return live;
  if (summary.sessionFile === undefined || !existsSync(summary.sessionFile)) return undefined;
  return openPersistedConversation(summary.sessionFile);
}

function processConversationMessage(log: ProcessLog): ConversationMessage {
  return { role: "bashExecution", command: log.command, output: log.output };
}

export function openProcessConversation(pi: ExtensionAPI, processId: string): AgentConversation | undefined {
  const initial = requestProcessLog(pi, processId);
  if (initial === undefined) return undefined;
  let message = processConversationMessage(initial);
  const listeners = new Set<() => void>();
  let unsubscribeSnapshot: (() => void) | undefined;
  const refresh = (): void => {
    const next = requestProcessLog(pi, processId);
    if (next === undefined) return;
    const updated = processConversationMessage(next);
    if (updated.command === message.command && updated.output === message.output) return;
    message = updated;
    for (const listener of listeners) listener();
  };
  return {
    messages: () => [message],
    subscribe: (listener) => {
      listeners.add(listener);
      if (unsubscribeSnapshot === undefined) unsubscribeSnapshot = watchProcesses(pi, () => refresh());
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeSnapshot?.();
          unsubscribeSnapshot = undefined;
        }
      };
    },
    cwd: () => process.cwd(),
    resolveTool: () => undefined,
  };
}
