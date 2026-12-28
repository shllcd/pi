export interface NamespaceEntry {
  readonly name: string;
  readonly kind: string;
  readonly detail?: string;
  readonly shape?: readonly number[];
  readonly size?: number;
  readonly dtype?: string;
  readonly cell: number;
  readonly op: string;
  readonly stale?: boolean;
  readonly persisted: boolean;
  readonly reason?: string;
}

export interface SnapshotPayload {
  readonly mode: "whole" | "names";
  readonly data?: string;
  readonly entries?: Readonly<Record<string, string>>;
  readonly sys_path?: readonly string[];
}

export interface RestoreReport {
  readonly restored: readonly string[];
  readonly errors: Readonly<Record<string, string>>;
  readonly manifest: readonly NamespaceEntry[];
}

export interface RuntimeState {
  readonly manifest?: readonly NamespaceEntry[];
  readonly snapshot?: SnapshotPayload | null;
  readonly interrupted?: boolean;
  readonly targets?: readonly string[];
  readonly removed?: readonly string[];
}

export interface TransitionName {
  readonly name: string;
  readonly kind?: string;
  readonly reason: string;
}

export interface StateTransition {
  readonly kind: "restart" | "interruption";
  readonly generation: number;
  readonly previousGeneration?: number;
  readonly restored: readonly NamespaceEntry[];
  readonly gone: readonly TransitionName[];
  readonly stale: readonly TransitionName[];
}

const INVENTORY_LIMIT = 80;

function formatKind(entry: NamespaceEntry): string {
  return entry.detail ? `${entry.kind}:${entry.detail}` : entry.kind;
}

function formatEntrySummary(entry: NamespaceEntry): string {
  const parts = [`${entry.name}(${formatKind(entry)}`];
  if (entry.shape) parts.push(` shape=${entry.shape.join("x")}`);
  if (entry.dtype) parts.push(` dtype=${entry.dtype}`);
  if (entry.size !== undefined) parts.push(` size=${entry.size}`);
  return `${parts.join("")})`;
}

function formatTransitionName(item: TransitionName): string {
  const kind = item.kind ? `(${item.kind})` : "";
  return `${item.name}${kind}: ${item.reason}`;
}

export function formatTransition(transition: StateTransition): string {
  const lines: string[] = [];
  if (transition.kind === "restart") {
    const generations =
      transition.previousGeneration !== undefined
        ? ` ${transition.previousGeneration}->${transition.generation}`
        : ` ${transition.generation}`;
    lines.push(`<python_state_transition kernel=${generations.trim()}>`);
    lines.push("Kernel restarted; namespace was restored from the last in-memory snapshot.");
  } else {
    lines.push(`<python_state_interrupted kernel=${transition.generation}>`);
    lines.push("Cell was interrupted or timed out; the kernel kept partial state.");
  }
  const restored = transition.restored.map(formatEntrySummary).join(", ");
  lines.push(`restored (${transition.restored.length}): ${restored || "(none)"}`);
  const gone = transition.gone.map(formatTransitionName).join(", ");
  lines.push(`gone (${transition.gone.length}): ${gone || "(none)"}`);
  const stale = transition.stale.map(formatTransitionName).join(", ");
  lines.push(`stale (${transition.stale.length}): ${stale || "(none)"}`);
  lines.push("</python_state_transition>");
  return lines.join("\n");
}

function formatEntryLine(entry: NamespaceEntry): string {
  const parts = [`${entry.name}: ${formatKind(entry)}`];
  if (entry.shape) parts.push(`shape=(${entry.shape.join(", ")})`);
  if (entry.dtype) parts.push(`dtype=${entry.dtype}`);
  if (entry.size !== undefined) parts.push(`size=${entry.size}`);
  parts.push(`cell=${entry.cell}`, `op=${entry.op}`);
  if (entry.stale) parts.push("STALE");
  if (!entry.persisted) parts.push(`[not-persisted${entry.reason ? `: ${entry.reason}` : ""}]`);
  return parts.join(" ");
}

function selectEntries(manifest: readonly NamespaceEntry[], full: boolean): { entries: readonly NamespaceEntry[]; hidden: number } {
  if (full || manifest.length <= INVENTORY_LIMIT) return { entries: manifest, hidden: 0 };
  const selected = new Map<string, NamespaceEntry>();
  for (const entry of manifest) {
    if (entry.kind === "module" || entry.stale || !entry.persisted) selected.set(entry.name, entry);
  }
  const byRecent = [...manifest].sort((left, right) => right.cell - left.cell || left.name.localeCompare(right.name));
  for (const entry of byRecent) {
    if (selected.size >= INVENTORY_LIMIT) break;
    selected.set(entry.name, entry);
  }
  const entries = manifest.filter((entry) => selected.has(entry.name));
  return { entries, hidden: manifest.length - entries.length };
}

export function formatInventory(manifest: readonly NamespaceEntry[], generation: number, cell: number, full = false): string {
  const lines = [`<python_state kernel=${generation} cell=${cell}>`];
  lines.push(
    "All listed names are live in this kernel generation unless marked STALE; absent names are not defined. Names marked [not-persisted] cannot survive a kernel restart.",
  );
  if (manifest.length === 0) {
    lines.push("namespace empty");
  } else {
    const { entries, hidden } = selectEntries(manifest, full);
    for (const entry of entries) lines.push(formatEntryLine(entry));
    if (hidden > 0) {
      lines.push(`... ${hidden} more entries; call ipython with inspect="namespace" for the full inventory`);
    }
  }
  lines.push("</python_state>");
  return lines.join("\n");
}

function previousMap(previous: readonly NamespaceEntry[]): Map<string, NamespaceEntry> {
  return new Map(previous.map((entry) => [entry.name, entry]));
}

export function computeRestartTransition(
  previous: readonly NamespaceEntry[],
  report: RestoreReport,
  interruptedTargets: readonly string[],
  previousGeneration: number,
  generation: number,
): StateTransition {
  const restoredByName = new Map(report.manifest.map((entry) => [entry.name, entry]));
  const previousByName = previousMap(previous);
  const targets = new Set(interruptedTargets);
  const restored: NamespaceEntry[] = [];
  const gone: TransitionName[] = [];
  const stale: TransitionName[] = [];
  for (const entry of previous) {
    const current = restoredByName.get(entry.name);
    if (!current) {
      const reason =
        report.errors[entry.name] ?? report.errors["*"] ?? (entry.persisted ? "missing from snapshot" : (entry.reason ?? "not persisted"));
      gone.push({ name: entry.name, kind: entry.kind, reason });
      continue;
    }
    if (targets.has(entry.name)) {
      stale.push({
        name: entry.name,
        kind: current.kind,
        reason: "restored to snapshot before interrupted cell; its update may not have been applied",
      });
    } else if (entry.stale) {
      stale.push({ name: entry.name, kind: current.kind, reason: "restored from snapshot but was already stale" });
    } else {
      restored.push(current);
    }
  }
  for (const entry of report.manifest) {
    if (!previousByName.has(entry.name)) restored.push(entry);
  }
  for (const name of interruptedTargets) {
    if (previousByName.has(name) || restoredByName.has(name)) continue;
    stale.push({ name, reason: "assigned in interrupted cell; not present in the last snapshot" });
  }
  restored.sort((left, right) => left.name.localeCompare(right.name));
  gone.sort((left, right) => left.name.localeCompare(right.name));
  stale.sort((left, right) => left.name.localeCompare(right.name));
  return { kind: "restart", generation, previousGeneration, restored, gone, stale };
}

export function computeInterruptionTransition(
  previous: readonly NamespaceEntry[],
  current: readonly NamespaceEntry[],
  removed: readonly string[],
  targets: readonly string[],
  generation: number,
): StateTransition {
  const currentByName = new Map(current.map((entry) => [entry.name, entry]));
  const previousByName = previousMap(previous);
  const removedSet = new Set(removed);
  const staleNames = new Set(targets);
  for (const entry of current) {
    if (entry.stale) staleNames.add(entry.name);
  }
  const stale: TransitionName[] = [];
  const gone: TransitionName[] = [];
  const handledGone = new Set<string>();
  for (const name of [...staleNames].sort()) {
    const entry = currentByName.get(name);
    if (entry) {
      stale.push({ name, kind: entry.kind, reason: "partial execution of interrupted cell; verify before reuse" });
    } else {
      const old = previousByName.get(name);
      gone.push({ name, kind: old?.kind, reason: "created or deleted by interrupted cell; not present" });
      handledGone.add(name);
    }
  }
  for (const name of removed) {
    if (handledGone.has(name) || currentByName.has(name)) continue;
    const old = previousByName.get(name);
    gone.push({ name, kind: old?.kind, reason: "deleted by interrupted cell" });
    handledGone.add(name);
  }
  for (const old of previous) {
    if (currentByName.has(old.name) || handledGone.has(old.name) || removedSet.has(old.name)) continue;
    gone.push({ name: old.name, kind: old.kind, reason: "removed during interrupted cell" });
  }
  stale.sort((left, right) => left.name.localeCompare(right.name));
  gone.sort((left, right) => left.name.localeCompare(right.name));
  return { kind: "interruption", generation, restored: [], gone, stale };
}

export function formatSessionBoundaryLoss(manifest: readonly NamespaceEntry[]): string {
  const entries = manifest.map(formatEntrySummary).join(", ");
  return [
    "<python_state_lost>",
    "Pi session boundary: the Python kernel and its in-memory snapshot are not persisted across Pi sessions.",
    manifest.length === 0 ? "The previous session had no recorded namespace entries." : `gone (${manifest.length}): ${entries}`,
    "</python_state_lost>",
  ].join("\n");
}
