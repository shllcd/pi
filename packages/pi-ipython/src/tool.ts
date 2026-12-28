import { Type } from "typebox";

import type { NamespaceEntry, StateTransition } from "./namespace.ts";

export const TOOL_NAME = "ipython";

export const ipythonParameters = Type.Object({
  code: Type.Optional(Type.String({ description: "Python source to run. Top-level await is supported." })),
  timeout_ms: Type.Optional(Type.Number({ description: "Timeout in milliseconds (default 60000)." })),
  inspect: Type.Optional(
    Type.Union([Type.Literal("namespace")], {
      description: 'Set to "namespace" to return the full live namespace inventory without running code.',
    }),
  ),
});

export type NestedCallStatus = "running" | "ok" | "error" | "cancelled";

export interface NestedCall {
  name: string;
  args: string;
  status: NestedCallStatus;
  durationMs?: number;
  error?: string;
}

export interface IpythonToolDetails {
  calls?: NestedCall[];
  ok?: boolean;
  durationMs?: number;
  fullOutputPath?: string;
  generation?: number;
  cell?: number;
  namespace?: readonly NamespaceEntry[];
  transition?: StateTransition;
}
