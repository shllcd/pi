import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CONTEXT_REQUEST_EVENT,
  CONTEXT_SNAPSHOT_EVENT,
  type ContextPressure,
  type ContextRequest,
  type ContextSnapshot,
} from "@shllcd/pi-compaction/src/api.ts";

import { createStatusFooter } from "./footer.ts";

function readPressure(value: unknown): ContextPressure {
  return value === "warning" || value === "error" ? value : undefined;
}

function readContextSnapshot(value: unknown): ContextSnapshot | undefined {
  if (typeof value !== "object" || value === null || !("pressure" in value)) return undefined;
  return { pressure: readPressure(value.pressure) };
}

export default function statusExtension(pi: ExtensionAPI): void {
  const home = process.env.HOME || process.env.USERPROFILE;
  const experimental = process.env.PI_EXPERIMENTAL === "1";
  let contextPressure: ContextPressure;
  let requestFooterRender: (() => void) | undefined;

  const refresh = () => requestFooterRender?.();

  const applyContextSnapshot = (value: unknown): void => {
    const snapshot = readContextSnapshot(value);
    if (snapshot === undefined) return;
    contextPressure = snapshot.pressure;
    refresh();
  };

  pi.events.on(CONTEXT_SNAPSHOT_EVENT, applyContextSnapshot);

  function requestContext(): void {
    const request: ContextRequest = {
      kind: "snapshot",
      reply: (value) => {
        applyContextSnapshot(value);
      },
    };
    pi.events.emit(CONTEXT_REQUEST_EVENT, request);
  }

  function installFooter(ctx: ExtensionContext): void {
    ctx.ui.setFooter((tui, theme, footerData) => {
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
      const requestRender = () => tui.requestRender();
      requestFooterRender = requestRender;
      const footer = createStatusFooter(ctx, theme, footerData, {
        home,
        experimental,
        autoCompactEnabled: () => pi.getSettings().compaction?.enabled ?? true,
        contextPressure: () => contextPressure,
      });
      return {
        render: (width) => footer.render(width),
        invalidate: () => footer.invalidate(),
        dispose: () => {
          unsubscribe();
          if (requestFooterRender === requestRender) requestFooterRender = undefined;
        },
      };
    });
  }

  pi.on("session_start", (_event, ctx) => {
    installFooter(ctx);
    requestContext();
  });
  pi.on("session_tree", (_event, ctx) => {
    installFooter(ctx);
    requestContext();
  });
  pi.on("session_shutdown", (_event, ctx) => {
    contextPressure = undefined;
    requestFooterRender = undefined;
    ctx.ui.setFooter(undefined);
  });
}
