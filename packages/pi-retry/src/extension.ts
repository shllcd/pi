import { isRetryableAssistantError, type AssistantMessage, type Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { isTransportError, readRetryPolicy, waitForRetry, wrapStream, type RetryPolicy, type StreamLike } from "./transport.ts";

const ORIGINALS = Symbol.for("@shllcd/pi-retry.originals");

type OriginalStreams = {
  stream: StreamLike;
  streamSimple: StreamLike;
};

type ProviderWithOriginals = Provider & {
  [key: symbol]: OriginalStreams | undefined;
};

export default function retryExtension(pi: ExtensionAPI): void {
  const wrappedProviders = new WeakSet<object>();
  let cycleFailures = 0;
  let waitCount = 0;
  let continuePending = false;

  function bindStream(provider: Provider, name: "stream" | "streamSimple"): StreamLike {
    const method = Reflect.get(provider, name) as StreamLike;
    return (model, context, options) => method.call(provider, model, context, options);
  }

  function wrapProvider(provider: Provider, policy: RetryPolicy): void {
    const target = provider as ProviderWithOriginals;
    const originals = target[ORIGINALS] ?? {
      stream: bindStream(provider, "stream"),
      streamSimple: bindStream(provider, "streamSimple"),
    };
    target[ORIGINALS] = originals;
    target.stream = wrapStream(originals.stream, policy) as Provider["stream"];
    target.streamSimple = wrapStream(originals.streamSimple, policy) as Provider["streamSimple"];
  }

  function ensureWrapped(ctx: ExtensionContext): void {
    const policy = readRetryPolicy(pi.getSettings().retry);
    const providerIds = new Set(ctx.modelRegistry.getAll().map((model) => model.provider));
    for (const providerId of providerIds) {
      const provider = ctx.modelRegistry.getProvider(providerId);
      if (!provider || wrappedProviders.has(provider)) continue;
      wrapProvider(provider, policy);
      wrappedProviders.add(provider);
    }
  }

  function resetRetries(): void {
    cycleFailures = 0;
    waitCount = 0;
    continuePending = false;
  }

  function lastAssistant(messages: readonly { role: string }[]): AssistantMessage | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "assistant") return message as AssistantMessage;
    }
    return undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    resetRetries();
    ctx.ui.setWorkingMessage("Working...");
    ensureWrapped(ctx);
  });
  pi.on("model_select", (_event, ctx) => ensureWrapped(ctx));
  pi.on("before_agent_start", (_event, ctx) => ensureWrapped(ctx));
  pi.on("context_with_system", (_event, ctx) => ensureWrapped(ctx));
  pi.on("session_before_compact", (_event, ctx) => ensureWrapped(ctx));
  pi.on("session_before_tree", (_event, ctx) => ensureWrapped(ctx));
  pi.on("agent_end", async (event, ctx) => {
    const assistant = lastAssistant(event.messages);
    if (!assistant) return;
    if (assistant.stopReason !== "error" || !isTransportError(assistant.errorMessage)) {
      resetRetries();
      return;
    }
    cycleFailures++;
    const policy = readRetryPolicy(pi.getSettings().retry);
    if (policy.maxRetries > 0 && isRetryableAssistantError(assistant) && cycleFailures <= policy.maxRetries) return;
    waitCount++;
    const completed = await waitForRetry(waitCount, policy, ctx.signal);
    if (completed && !ctx.signal?.aborted) continuePending = true;
  });
  pi.on("agent_before_settle", (event) => {
    if (!continuePending) return;
    continuePending = false;
    cycleFailures = 0;
    for (let index = event.context.contextEntries.length - 1; index >= 0; index--) {
      const entry = event.context.contextEntries[index];
      if (!entry) continue;
      const isFailedAttempt = entry.messages.some(
        (message) => message.role === "assistant" && message.stopReason === "error" && isTransportError(message.errorMessage),
      );
      if (!isFailedAttempt) continue;
      if (entry.sourceEntry?.type !== "message") return;
      return {
        entries: [...event.entries, { type: "context_edit", targetId: entry.sourceEntry.id, replacement: null }],
        continue: true,
      };
    }
  });
  pi.on("agent_settled", () => {
    resetRetries();
  });
}
