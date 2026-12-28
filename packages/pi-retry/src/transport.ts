import {
  createAssistantMessageEventStream,
  DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
  retryDelayMs,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { RetrySettings } from "@earendil-works/pi-coding-agent";

const DEFAULT_BASE_DELAY_MS = 2000;
const DEFAULT_MAX_RETRIES = 3;

const HTTP_STATUS_ERROR_PATTERN =
  /^\s*[45]\d\d\b|\b(?:http|status|code|api)\b[^\n]{0,30}\b[45]\d\d\b|\(\s*[45]\d\d\s*\)|(?<![\w:.=&])(?:4\d\d|5\d\d)(?![\w:.])(?!\s*(?:ms|milliseconds?|secs?|seconds?|bytes?)\b)/i;

const TRANSPORT_ERROR_PATTERN = new RegExp(
  [
    "\\bUND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT\\b",
    "\\bUND_ERR_(?:SOCKET|CLOSED|RES_CONTENT_LENGTH_MISMATCH)\\b",
    "\\b(?:ETIMEDOUT|ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EHOSTDOWN|ENETRESET|ENOBUFS|ENOTCONN|ERR_STREAM_PREMATURE_CLOSE|ERR_HTTP2_STREAM_CANCEL|ERR_SOCKET_CLOSED)\\b",
    "\\bfetch failed\\b",
    "\\bconnection (?:error|reset|closed|refused|aborted|terminated|lost)\\b",
    "\\bnetwork (?:error|timeout|connection)\\b",
    "\\bconnection reset by peer\\b",
    "\\bsocket hang up\\b",
    "\\bother side closed\\b",
    "\\bpremature close\\b",
    "\\breset before headers\\b",
    "\\bgetaddrinfo\\b",
    "\\btimed? out\\b",
    "\\btimeout (?:error|of \\d+\\s*ms)\\b",
    "\\b(?:connect|connection|request|headers|body|idle) timeout\\b",
    "\\bstream (?:ended|disconnected) (?:before|without)\\b",
    "\\bended without\\b",
    "\\bended the response before it was complete\\b",
    "\\breported a failure while generating the response\\b",
    "\\bconnection to the provider was reset\\b",
    "\\bpending stream has been canceled\\b",
    "\\bwebsocket (?:closed|error)\\b",
  ].join("|"),
  "i",
);

export interface RetryPolicy {
  baseDelayMs: number;
  maxAgentDelayMs: number;
  maxRetries: number;
}

export type StreamLike = (model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => AssistantMessageEventStream;

export function readRetryPolicy(settings: RetrySettings | undefined): RetryPolicy {
  return {
    baseDelayMs: settings?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    maxAgentDelayMs: settings?.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
    maxRetries: settings?.enabled === false ? 0 : (settings?.maxRetries ?? DEFAULT_MAX_RETRIES),
  };
}

export function isTransportError(message: string | undefined): boolean {
  if (!message || HTTP_STATUS_ERROR_PATTERN.test(message)) return false;
  return TRANSPORT_ERROR_PATTERN.test(message);
}

export function waitForRetry(attempt: number, policy: RetryPolicy, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  const delayMs = Math.max(0, retryDelayMs(policy, attempt));
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function wrapStream(stream: StreamLike, policy: RetryPolicy): StreamLike {
  return (model, context, options) => {
    const output = createAssistantMessageEventStream();
    void pumpStream(stream, model, context, options, policy, output);
    return output;
  };
}

function usage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function emptyError(model: Model<Api>, stopReason: "error" | "aborted", errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usage(),
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortedMessage(model: Model<Api>, failure?: AssistantMessage): AssistantMessage {
  return {
    ...(failure ?? emptyError(model, "aborted", "Request aborted")),
    stopReason: "aborted",
    errorMessage: "Request aborted",
  };
}

function finishWithError(output: AssistantMessageEventStream, error: AssistantMessage): void {
  const event: AssistantMessageEvent = {
    type: "error",
    reason: error.stopReason === "aborted" ? "aborted" : "error",
    error,
  };
  output.push(event);
  output.end(error);
}

function flush(output: AssistantMessageEventStream, events: AssistantMessageEvent[]): void {
  for (const event of events) output.push(event);
  events.length = 0;
}

async function pumpStream(
  stream: StreamLike,
  model: Model<Api>,
  context: TranscriptContext,
  options: StreamOptions | undefined,
  policy: RetryPolicy,
  output: AssistantMessageEventStream,
): Promise<void> {
  const signal = options?.signal;
  let retryAttempt = 0;
  for (;;) {
    if (signal?.aborted) {
      finishWithError(output, abortedMessage(model));
      return;
    }
    const buffered: AssistantMessageEvent[] = [];
    let forwarding = false;
    let failure: AssistantMessage | undefined;
    let lastPartial: AssistantMessage | undefined;
    let inner: AssistantMessageEventStream | undefined;
    try {
      inner = stream(model, context, options);
    } catch (error) {
      const message = errorMessageOf(error);
      if (!signal?.aborted && isTransportError(message)) {
        failure = emptyError(model, "error", message);
      } else {
        finishWithError(output, signal?.aborted ? abortedMessage(model) : emptyError(model, "error", message));
        return;
      }
    }
    if (inner && !failure) {
      try {
        for await (const event of inner) {
          if (!forwarding) {
            if (event.type === "start") {
              buffered.push(event);
              continue;
            }
            if (event.type === "error") {
              if (!signal?.aborted && event.reason !== "aborted" && isTransportError(event.error.errorMessage)) {
                failure = event.error;
                break;
              }
              flush(output, buffered);
              output.push(event);
              output.end(event.error);
              return;
            }
            forwarding = true;
            flush(output, buffered);
          }
          if (event.type === "done") {
            output.push(event);
            output.end(event.message);
            return;
          }
          if (event.type === "error") {
            output.push(event);
            output.end(event.error);
            return;
          }
          lastPartial = event.partial;
          output.push(event);
        }
      } catch (error) {
        const message = errorMessageOf(error);
        if (!forwarding && !signal?.aborted && isTransportError(message)) {
          failure = emptyError(model, "error", message);
        } else if (forwarding) {
          const aborted = signal?.aborted;
          finishWithError(
            output,
            lastPartial
              ? { ...lastPartial, stopReason: aborted ? "aborted" : "error", errorMessage: aborted ? "Request aborted" : message }
              : emptyError(model, aborted ? "aborted" : "error", aborted ? "Request aborted" : message),
          );
          return;
        } else {
          flush(output, buffered);
          finishWithError(output, signal?.aborted ? abortedMessage(model) : emptyError(model, "error", message));
          return;
        }
      }
    }
    if (!failure) {
      if (forwarding) {
        finishWithError(output, emptyError(model, "error", "Provider stream ended without a terminal response event"));
        return;
      }
      failure = emptyError(model, "error", "Provider stream ended without a terminal response event");
    }
    if (signal?.aborted) {
      finishWithError(output, abortedMessage(model, failure));
      return;
    }
    retryAttempt++;
    if (!(await waitForRetry(retryAttempt, policy, signal))) {
      finishWithError(output, abortedMessage(model, failure));
      return;
    }
  }
}
