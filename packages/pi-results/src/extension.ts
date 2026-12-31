import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { budgetText } from "./budget.ts";

const MAX_RESULT_CHARS = 8000;

export default function resultsExtension(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => {
    let changed = false;
    const content = event.content.map((block) => {
      if (block.type !== "text") return block;
      const text = budgetText(block.text, MAX_RESULT_CHARS);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    if (!changed) return;
    return { content, ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
  });
}
