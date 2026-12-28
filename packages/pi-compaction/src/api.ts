export const CONTEXT_SNAPSHOT_EVENT = "pi-compaction:snapshot";
export const CONTEXT_REQUEST_EVENT = "pi-compaction:request";

export type ContextPressure = "warning" | "error" | undefined;

export interface ContextSnapshot {
  pressure: ContextPressure;
}

export type ContextRequest = {
  kind: "snapshot";
  reply: (snapshot: ContextSnapshot) => void;
};
