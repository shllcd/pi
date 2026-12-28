import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  compact,
  estimateTokens,
  type CompactionEntry,
  type FileOperations,
  type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";

export type PreparedCompaction = Parameters<typeof compact>[0];

export interface BoundarySettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

type BoundaryMessage = ProjectedSessionEntry["messages"][number];

function isTurnStartMessage(message: BoundaryMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function isCutPointMessage(message: BoundaryMessage): boolean {
  return message.role === "assistant" || isTurnStartMessage(message);
}

function extractCompactionMessages(entry: ProjectedSessionEntry): AgentMessage[] {
  if (entry.sourceEntry.type === "compaction") return [];
  return entry.messages.filter((message) => message.role !== "system");
}

function recordFileOp(toolName: string, args: unknown, fileOps: FileOperations): void {
  if (typeof args !== "object" || args === null) return;
  const path = (args as { path?: unknown }).path;
  if (typeof path !== "string" || path.length === 0) return;
  switch (toolName) {
    case "read":
      fileOps.read.add(path);
      break;
    case "write":
      fileOps.written.add(path);
      break;
    case "edit":
      fileOps.edited.add(path);
      break;
  }
}

function extractFileOpsFromMessage(message: BoundaryMessage, fileOps: FileOperations): void {
  if (message.role === "toolResult") {
    for (const call of message.nestedCalls?.calls ?? []) {
      recordFileOp(call.name, call.arguments, fileOps);
    }
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (typeof block !== "object" || block === null) continue;
    if (block.type !== "toolCall") continue;
    recordFileOp(block.name, block.arguments, fileOps);
  }
}

export function collectFileOperations(messages: readonly AgentMessage[], prevCompaction: CompactionEntry | undefined): FileOperations {
  const fileOps: FileOperations = {
    read: new Set(),
    written: new Set(),
    edited: new Set(),
  };
  if (prevCompaction?.details && typeof prevCompaction.details === "object") {
    const details = prevCompaction.details as { readFiles?: unknown; modifiedFiles?: unknown };
    if (Array.isArray(details.readFiles)) {
      for (const file of details.readFiles) {
        if (typeof file === "string") fileOps.read.add(file);
      }
    }
    if (Array.isArray(details.modifiedFiles)) {
      for (const file of details.modifiedFiles) {
        if (typeof file === "string") fileOps.edited.add(file);
      }
    }
  }
  for (const message of messages) {
    extractFileOpsFromMessage(message, fileOps);
  }
  return fileOps;
}

export function prepareBoundaryCompaction(
  projectedEntries: readonly ProjectedSessionEntry[],
  settings: BoundarySettings,
  tokensBefore: number,
  isPersistedEntry?: (id: string) => boolean,
): PreparedCompaction | undefined {
  if (projectedEntries.length > 0 && projectedEntries[projectedEntries.length - 1]!.sourceEntry.type === "compaction") {
    return undefined;
  }
  const prevCompactionIndex = projectedEntries.findIndex((entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0);
  const prevCompaction = prevCompactionIndex >= 0 ? (projectedEntries[prevCompactionIndex]!.sourceEntry as CompactionEntry) : undefined;
  const previousSummary = prevCompaction?.summary;
  const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
  const boundaryEnd = projectedEntries.length;

  const cutPoints: number[] = [];
  for (let i = boundaryStart; i < boundaryEnd; i++) {
    const entry = projectedEntries[i]!;
    if (
      entry.sourceEntry.type !== "compaction" &&
      (!isPersistedEntry || isPersistedEntry(entry.sourceEntry.id)) &&
      entry.messages.some(isCutPointMessage)
    ) {
      cutPoints.push(i);
    }
  }
  if (cutPoints.length === 0) return undefined;

  let accumulatedTokens = 0;
  let cutIndex = cutPoints[0]!;
  for (let i = boundaryEnd - 1; i >= boundaryStart; i--) {
    const messageTokens = projectedEntries[i]!.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (messageTokens === 0) continue;
    accumulatedTokens += messageTokens;
    if (accumulatedTokens >= settings.keepRecentTokens) {
      cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1]!;
      break;
    }
  }

  while (cutIndex > boundaryStart) {
    const previous = projectedEntries[cutIndex - 1]!;
    if (
      previous.sourceEntry.type === "compaction" ||
      previous.messages.length > 0 ||
      (isPersistedEntry && !isPersistedEntry(previous.sourceEntry.id))
    ) {
      break;
    }
    cutIndex--;
  }

  const cutEntry = projectedEntries[cutIndex]!;
  const startsTurn = cutEntry.sourceEntry.type !== "compaction" && cutEntry.messages.some(isTurnStartMessage);
  let turnStartIndex = -1;
  if (!startsTurn) {
    for (let i = cutIndex; i >= boundaryStart; i--) {
      const entry = projectedEntries[i]!;
      if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isTurnStartMessage)) {
        turnStartIndex = i;
        break;
      }
    }
  }
  const isSplitTurn = !startsTurn && turnStartIndex !== -1;
  const firstKeptEntryId = cutEntry.sourceEntry.id;
  if (!firstKeptEntryId) return undefined;

  const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;
  const messagesToSummarize = projectedEntries.slice(boundaryStart, historyEnd).flatMap(extractCompactionMessages);
  const turnPrefixMessages = isSplitTurn ? projectedEntries.slice(turnStartIndex, cutIndex).flatMap(extractCompactionMessages) : [];
  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return undefined;
  }

  const fileOps = collectFileOperations([...messagesToSummarize, ...turnPrefixMessages], prevCompaction);
  return {
    firstKeptEntryId,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn,
    tokensBefore,
    previousSummary,
    fileOps,
    settings,
  };
}
