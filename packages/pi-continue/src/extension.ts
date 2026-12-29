import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const TRIGGERS = new Set([".", "-"]);
const CONTINUE_CUSTOM_TYPE = "pi-continue";
const CONTINUE_CONTENT = "Continue where you left off.";

function hasPreviousTurn(ctx: ExtensionContext): boolean {
  if (!ctx.isIdle()) return true;
  return ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant");
}

export default function continueExtension(pi: ExtensionAPI): void {
  pi.on("input", (event, ctx) => {
    if (!TRIGGERS.has(event.text.trim())) return;
    if (!hasPreviousTurn(ctx)) {
      ctx.ui.notify("Nothing to continue yet.", "info");
      return { action: "handled" };
    }
    pi.sendMessage({ customType: CONTINUE_CUSTOM_TYPE, content: CONTINUE_CONTENT, display: false }, { triggerTurn: true });
    return { action: "handled" };
  });
}
