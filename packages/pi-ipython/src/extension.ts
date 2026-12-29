import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir, type AgentToolResult, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { reapDeadHosts } from "./journal.ts";
import { PythonKernel } from "./kernel.ts";
import { formatInventory, formatSessionBoundaryLoss, formatTransition, type NamespaceEntry } from "./namespace.ts";
import { previewNestedArgs, previewNestedError } from "./nested-calls.ts";
import { formatResultHeader, limitText } from "./output.ts";
import { resolvePython } from "./python.ts";
import { ipythonRenderers } from "./renderer.ts";
import { TOOL_NAME, ipythonParameters, type IpythonToolDetails, type NestedCall } from "./tool.ts";

const STATE_LOST_TYPE = "python_state_lost";
const POLICY_TYPE = "python_policy";
const POLICY_TEXT =
  "Use the ipython tool for Python scripts, data analysis, and data transformations. Never run Python through bash with python3 -c, heredocs, or one-off .py scripts, even if earlier tool calls used bash for Python. Saved background scripts may run only through the bash tool with background: true.";
const RUNTIME_PATH = fileURLToPath(new URL("./runtime.py", import.meta.url));
const OUTPUT_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000 };

interface ScriptToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

function lastNamespace(branch: readonly unknown[]): readonly NamespaceEntry[] | undefined {
  let manifest: readonly NamespaceEntry[] | undefined;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: string; message?: { role?: string; toolName?: string; details?: unknown } };
    if (record.type !== "message" || record.message?.role !== "toolResult" || record.message.toolName !== TOOL_NAME) {
      continue;
    }
    const details = record.message.details as { namespace?: unknown } | undefined;
    if (Array.isArray(details?.namespace)) manifest = details.namespace as NamespaceEntry[];
  }
  return manifest;
}

interface ScriptToolOutcome {
  result: ScriptToolResult;
  isError: boolean;
}

function toolText(result: ScriptToolResult): string {
  return (result.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function scriptValue(outcome: ScriptToolOutcome): unknown {
  if (outcome.result.structuredContent !== undefined) return outcome.result.structuredContent;
  const text = toolText(outcome.result);
  if (outcome.isError) throw new Error(text || "Tool failed");
  return text;
}

export default function pythonExtension(pi: ExtensionAPI): void {
  const stateDirectory = join(tmpdir(), `pi-ipython-${randomUUID()}`);
  const journalDirectory = join(getAgentDir(), "pi-ipython", "journal");
  const environment = {
    agentDir: getAgentDir(),
    override: process.env.PI_PYTHON_BIN,
    path: process.env.PATH,
    home: homedir(),
  };
  let kernelPromise: Promise<PythonKernel> | undefined;

  const getKernel = (cwd: string): Promise<PythonKernel> => {
    if (!kernelPromise) {
      kernelPromise = resolvePython(environment)
        .then((python) => new PythonKernel(python, RUNTIME_PATH, cwd, journalDirectory, stateDirectory))
        .catch((error: unknown) => {
          kernelPromise = undefined;
          throw error;
        });
    }
    return kernelPromise;
  };

  pi.on("session_start", async (_event, ctx) => {
    const pending = kernelPromise;
    kernelPromise = undefined;
    if (pending) {
      const kernel = await pending.catch(() => undefined);
      await kernel?.close();
    }
    rmSync(stateDirectory, { recursive: true, force: true });
    reapDeadHosts(journalDirectory);
    const branch = ctx.sessionManager.getBranch();
    const hadPython = branch.some(
      (entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TOOL_NAME,
    );
    if (hadPython) {
      const content = formatSessionBoundaryLoss(lastNamespace(branch) ?? []);
      pi.sendMessage({ customType: STATE_LOST_TYPE, content, display: false }, { deliverAs: "nextTurn" });
    }
  });

  pi.on("session_shutdown", async () => {
    const pending = kernelPromise;
    kernelPromise = undefined;
    if (pending) {
      const kernel = await pending.catch(() => undefined);
      await kernel?.close();
    }
    rmSync(stateDirectory, { recursive: true, force: true });
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const hasPolicy = ctx.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === POLICY_TYPE);
    if (hasPolicy) return;
    return {
      message: {
        customType: POLICY_TYPE,
        content: POLICY_TEXT,
        display: false,
      },
    };
  });

  pi.registerTool({
    name: TOOL_NAME,
    label: "Python",
    description:
      'Run Python in a persistent interpreter. Variables, imports and functions survive across calls in the session. Every result includes a live namespace inventory with types, sizes/shapes, last-change cell, and provenance; use inspect="namespace" for the full list. Names are valid only for the current kernel generation unless restored after a restart, in which case the result lists exactly which names were restored, gone, or stale. Persistable names are restored after a kernel restart from an in-memory snapshot held in the host process (never written to disk and not secret-filtered); live handles, generators, locks, and other unpersistable objects are marked not-persisted and are gone after restart. Namespace state is not persisted across Pi sessions. Top-level await works. A call blocks until the cell returns; for waits or long-running work, write a script file and start it with the bash tool (background: true) instead of blocking here. Call other Pi tools from Python with `await tools.<name>(args)` and print results; structured tool results arrive as dicts.',
    promptSnippet:
      "Run Python in a persistent interpreter; check the namespace inventory before re-importing; call tools with await tools.<name>(args)",
    promptGuidelines: [
      "Use the ipython tool for interactive Python scripts, data analysis, and data transformation. Never run Python through bash with python3 - << heredocs, python -c, or temporary one-off scripts; the only exception is starting a saved Python script as a background process with the bash tool (`background: true`, command `python3 path/to/script.py`).",
      "Do not block inside ipython with sleep, time.sleep, asyncio.sleep, or long-running cells. For waiting or long-running Python work, write a script file and start it as a background process with the bash tool (`background: true`, command `python3 path/to/script.py`), then finish your turn and wait for the completion message.",
      "The ipython tool keeps variables, imports, and functions across calls in the session; check the python_state inventory before re-importing or recomputing, and reuse listed names. Names not in the inventory are not defined. After a python_state_transition report, use only restored names; recreate gone names and verify stale ones before relying on them.",
      'From ipython, call other tools as `await tools.bash({command: "..."})`, `await tools.read({path: "..."})`, and so on; results are structured dicts for tools with structured output.',
    ],
    parameters: ipythonParameters,
    ...ipythonRenderers,
    async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext): Promise<AgentToolResult<IpythonToolDetails>> {
      if (params.inspect === "namespace") {
        if (typeof params.code === "string" && params.code.trim().length > 0) {
          return {
            content: [{ type: "text" as const, text: 'Python failed\nUse either code or inspect="namespace", not both' }],
            details: { ok: false, durationMs: 0 },
            isError: true,
          };
        }
        const startedAt = performance.now();
        try {
          const instance = await getKernel(ctx.cwd);
          const view = await instance.inspectState();
          const parts: string[] = [];
          if (view.transition) parts.push(formatTransition(view.transition));
          parts.push(formatInventory(view.manifest, view.generation, view.cell, true));
          const durationMs = performance.now() - startedAt;
          return {
            content: [{ type: "text" as const, text: parts.join("\n") }],
            details: {
              ok: true,
              durationMs,
              generation: view.generation,
              cell: view.cell,
              namespace: view.manifest,
              ...(view.transition ? { transition: view.transition } : {}),
            },
          };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: `Python state unavailable\n${text}` }],
            details: { ok: false, durationMs: performance.now() - startedAt },
            isError: true,
          };
        }
      }
      if (typeof params.code !== "string") {
        return {
          content: [{ type: "text" as const, text: 'Python failed\ncode is required unless inspect="namespace" is set' }],
          details: { ok: false, durationMs: 0 },
          isError: true,
        };
      }
      const calls: NestedCall[] = [];
      const snapshot = (): NestedCall[] => calls.map((call) => ({ ...call }));
      const publish = () => onUpdate?.({ content: [], details: { calls: snapshot() } });
      publish();
      const instance = await getKernel(ctx.cwd);
      const callTool = async (name: string, args: unknown, callSignal: AbortSignal | undefined) => {
        const record: NestedCall = { name, args: previewNestedArgs(args), status: "running" };
        calls.push(record);
        publish();
        const startedAt = performance.now();
        try {
          const outcome = (await ctx.executeTool(name, args, { signal: callSignal })) as ScriptToolOutcome;
          record.durationMs = performance.now() - startedAt;
          if (outcome.isError) {
            record.status = callSignal?.aborted ? "cancelled" : "error";
            record.error = previewNestedError(toolText(outcome.result) || `Tool "${name}" failed`);
          } else {
            record.status = "ok";
          }
          publish();
          return scriptValue(outcome);
        } catch (error) {
          if (record.status === "running") {
            record.durationMs = performance.now() - startedAt;
            record.status = callSignal?.aborted ? "cancelled" : "error";
            record.error = previewNestedError(error instanceof Error ? error.message : String(error));
            publish();
          }
          throw error;
        }
      };
      const result = await instance.execute(params.code, {
        signal,
        timeoutMs: params.timeout_ms,
        callTool,
      });
      const spillPath = join(stateDirectory, `python-output-${randomUUID()}.log`);
      const combined: string[] = [];
      if (result.stdout) combined.push(result.stdout.replace(/\n$/, ""));
      if (result.stderr) combined.push(`[stderr]\n${result.stderr.replace(/\n$/, "")}`);
      if (result.result !== undefined) combined.push(result.result);
      if (result.error) combined.push(result.error.replace(/\n$/, ""));
      if (combined.length === 0) combined.push("(no output)");
      const limited = limitText(combined.join("\n"), OUTPUT_LIMITS, spillPath);
      if (limited.full !== undefined) writeFileSync(spillPath, limited.full, "utf8");
      const transitionText = result.transition ? `${formatTransition(result.transition)}\n` : "";
      const inventoryText = formatInventory(result.manifest, result.generation, result.cell);
      const header = formatResultHeader(result.ok, result.durationMs);
      const finalCalls = snapshot();
      for (const call of finalCalls) {
        if (call.status === "running") call.status = "cancelled";
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `${header}${transitionText}${limited.text}\n${inventoryText}`,
          },
        ],
        details: {
          ok: result.ok,
          durationMs: result.durationMs,
          calls: finalCalls,
          generation: result.generation,
          cell: result.cell,
          namespace: result.manifest,
          ...(result.transition ? { transition: result.transition } : {}),
          ...(limited.full !== undefined ? { fullOutputPath: spillPath } : {}),
        },
        ...(result.ok ? {} : { isError: true }),
      };
    },
  });
}
