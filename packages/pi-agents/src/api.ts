import type { ExtensionAPI, ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";

const AGENT_SNAPSHOT_EVENT = "pi-agents:agents:snapshot";
const AGENT_REQUEST_EVENT = "pi-agents:agents:request";

const AGENT_STATUSES = ["queued", "running", "completed", "failed", "stopped"] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];

export function parseAgentStatus(value: unknown): AgentStatus | undefined {
  if (typeof value !== "string") return undefined;
  return (AGENT_STATUSES as readonly string[]).includes(value) ? (value as AgentStatus) : undefined;
}

export interface AgentSummary {
  id: string;
  type: string;
  description: string;
  status: AgentStatus;
  depth: number;
  startedAt: number;
  completedAt?: number;
  error?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  tokens: number;
  parentAgentId?: string;
  sessionFile?: string;
}

export interface ConversationMessage {
  role: string;
  content?: unknown;
  command?: string;
  output?: string;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
}

export interface AgentConversation {
  messages(): readonly ConversationMessage[];
  subscribe(listener: () => void): () => void;
  cwd(): string;
  resolveTool(name: string): ToolRenderers | ToolDefinition<any, any, any> | undefined;
}

interface AgentSnapshot {
  agents: readonly AgentSummary[];
}

type AgentRequest =
  | { kind: "list"; reply: (agents: readonly AgentSummary[]) => void }
  | { kind: "conversation"; agentId: string; reply: (conversation: AgentConversation | undefined) => void };

function parseAgentSummary(value: unknown): AgentSummary | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as {
    id?: unknown;
    type?: unknown;
    description?: unknown;
    status?: unknown;
    depth?: unknown;
    startedAt?: unknown;
    completedAt?: unknown;
    error?: unknown;
    provider?: unknown;
    modelId?: unknown;
    thinkingLevel?: unknown;
    tokens?: unknown;
    parentAgentId?: unknown;
    sessionFile?: unknown;
  };
  const status = parseAgentStatus(entry.status);
  if (
    typeof entry.id !== "string" ||
    typeof entry.type !== "string" ||
    typeof entry.description !== "string" ||
    status === undefined ||
    typeof entry.depth !== "number" ||
    typeof entry.startedAt !== "number" ||
    typeof entry.tokens !== "number"
  ) {
    return undefined;
  }
  return {
    id: entry.id,
    type: entry.type,
    description: entry.description,
    status,
    depth: entry.depth,
    startedAt: entry.startedAt,
    tokens: entry.tokens,
    ...(typeof entry.completedAt === "number" ? { completedAt: entry.completedAt } : {}),
    ...(typeof entry.error === "string" ? { error: entry.error } : {}),
    ...(typeof entry.provider === "string" ? { provider: entry.provider } : {}),
    ...(typeof entry.modelId === "string" ? { modelId: entry.modelId } : {}),
    ...(typeof entry.thinkingLevel === "string" ? { thinkingLevel: entry.thinkingLevel } : {}),
    ...(typeof entry.parentAgentId === "string" ? { parentAgentId: entry.parentAgentId } : {}),
    ...(typeof entry.sessionFile === "string" ? { sessionFile: entry.sessionFile } : {}),
  };
}

function parseAgentSummaries(value: unknown): readonly AgentSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const agents: AgentSummary[] = [];
  for (const item of value) {
    const agent = parseAgentSummary(item);
    if (agent !== undefined) agents.push(agent);
  }
  return agents;
}

function parseAgentSnapshot(value: unknown): AgentSnapshot | undefined {
  if (typeof value !== "object" || value === null || !("agents" in value)) return undefined;
  const agents = parseAgentSummaries(value.agents);
  if (agents === undefined) return undefined;
  return { agents };
}

function parseAgentConversation(value: unknown): AgentConversation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as { messages?: unknown; subscribe?: unknown; cwd?: unknown; resolveTool?: unknown };
  if (
    typeof candidate.messages !== "function" ||
    typeof candidate.subscribe !== "function" ||
    typeof candidate.cwd !== "function" ||
    typeof candidate.resolveTool !== "function"
  ) {
    return undefined;
  }
  return value as AgentConversation;
}

function parseAgentRequest(value: unknown): AgentRequest | undefined {
  if (typeof value !== "object" || value === null || !("kind" in value) || !("reply" in value)) return undefined;
  if (typeof value.reply !== "function") return undefined;
  if (value.kind === "list") {
    return { kind: "list", reply: value.reply as (agents: readonly AgentSummary[]) => void };
  }
  if (value.kind === "conversation" && "agentId" in value && typeof value.agentId === "string") {
    return {
      kind: "conversation",
      agentId: value.agentId,
      reply: value.reply as (conversation: AgentConversation | undefined) => void,
    };
  }
  return undefined;
}

export function publishAgents(pi: ExtensionAPI, agents: readonly AgentSummary[]): void {
  pi.events.emit(AGENT_SNAPSHOT_EVENT, { agents } satisfies AgentSnapshot);
}

export function watchAgents(pi: ExtensionAPI, listener: (agents: readonly AgentSummary[]) => void): () => void {
  return pi.events.on(AGENT_SNAPSHOT_EVENT, (value) => {
    const snapshot = parseAgentSnapshot(value);
    if (snapshot !== undefined) listener(snapshot.agents);
  });
}

export function requestAgentList(pi: ExtensionAPI): readonly AgentSummary[] | undefined {
  let agents: readonly AgentSummary[] | undefined;
  const outgoing: AgentRequest = {
    kind: "list",
    reply: (value) => {
      agents = parseAgentSummaries(value);
    },
  };
  pi.events.emit(AGENT_REQUEST_EVENT, outgoing);
  return agents;
}

export function requestAgentConversation(pi: ExtensionAPI, agentId: string): AgentConversation | undefined {
  let conversation: AgentConversation | undefined;
  const outgoing: AgentRequest = {
    kind: "conversation",
    agentId,
    reply: (value) => {
      conversation = parseAgentConversation(value);
    },
  };
  pi.events.emit(AGENT_REQUEST_EVENT, outgoing);
  return conversation;
}

export function serveAgents(
  pi: ExtensionAPI,
  handlers: {
    list: () => readonly AgentSummary[];
    conversation: (agentId: string) => AgentConversation | undefined;
  },
): void {
  pi.events.on(AGENT_REQUEST_EVENT, (value) => {
    const request = parseAgentRequest(value);
    if (request === undefined) return;
    if (request.kind === "list") request.reply(handlers.list());
    else request.reply(handlers.conversation(request.agentId));
  });
}
