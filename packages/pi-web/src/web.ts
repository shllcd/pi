import type { Block, ExtractedDocument } from "./document.ts";
import { extractFeed } from "./feed.ts";
import { extractHtml } from "./html.ts";

export interface FetchOptions {
  deadlineMs: number;
  lang?: string;
  signal?: AbortSignal;
}

export interface FetchSuccess {
  ok: true;
  status: number;
  requestedUrl: string;
  finalUrl: string;
  contentType: string;
  doc: ExtractedDocument;
  thin: boolean;
  pages?: number;
}

export interface FetchFailure {
  ok: false;
  kind: "timeout" | "network" | "http" | "unsupported";
  status: number;
  requestedUrl: string;
  finalUrl: string;
  message: string;
  code: string;
  verdict?: string;
  errorKind?: string;
  fetchError?: string;
}

export type FetchOutcome = FetchSuccess | FetchFailure;

function sniffCharset(bytes: Uint8Array, headerType: string | null): string {
  const headerMatch = headerType?.match(/charset\s*=\s*["']?([^;\s"']+)/i);
  if (headerMatch?.[1]) return headerMatch[1];
  const head = Buffer.from(bytes.subarray(0, 2048)).toString("latin1");
  const meta = head.match(/<meta[^>]+charset\s*=\s*["']?([a-z0-9_-]+)/i);
  if (meta?.[1]) return meta[1];
  return "utf-8";
}

function decodeBytes(bytes: Uint8Array, contentType: string | null): string {
  let label = sniffCharset(bytes, contentType).toLowerCase();
  if (label === "iso-8859-1" || label === "latin1" || label === "latin-1") label = "windows-1252";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function errorKindForStatus(status: number): { verdict: string; errorKind: string } {
  if (status === 401 || status === 407) return { verdict: "AuthWall", errorKind: "walled" };
  if (status === 403 || status === 429) return { verdict: "Blocked", errorKind: "permanent" };
  if (status === 404 || status === 410) return { verdict: "SoftNotFound", errorKind: "permanent" };
  if (status >= 500) return { verdict: "ServerError", errorKind: "transient" };
  return { verdict: "HttpError", errorKind: "permanent" };
}

function classifyContentType(contentType: string, bytes: Uint8Array): "html" | "json" | "feed" | "pdf" | "text" | "binary" {
  const lower = contentType.toLowerCase();
  if (lower.includes("text/html") || lower.includes("application/xhtml")) return "html";
  if (lower.includes("application/json") || lower.includes("+json") || lower.includes("text/json")) return "json";
  if (lower.includes("application/pdf")) return "pdf";
  if (lower.includes("rss") || lower.includes("atom") || lower.includes("application/xml") || lower.includes("text/xml")) return "feed";
  if (lower.startsWith("text/") || lower.includes("markdown") || lower.includes("yaml") || lower.includes("toml")) return "text";
  if (bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") return "pdf";
  return "binary";
}

function rawDocument(text: string, sourceUrl: string, contentKind: string, title = ""): ExtractedDocument {
  const blocks: Block[] = text ? [{ kind: "raw", plain: text, md: text, mdNoLinks: text }] : [];
  return { title, description: "", lang: null, blocks, links: [], sourceUrl, contentKind };
}

async function parseResponse(bytes: Uint8Array, contentType: string, finalUrl: string): Promise<FetchSuccess | FetchFailure> {
  const kind = classifyContentType(contentType, bytes);
  if (kind === "binary") {
    return {
      ok: false,
      kind: "unsupported",
      status: 200,
      requestedUrl: finalUrl,
      finalUrl,
      message: `unsupported content type: ${contentType || "unknown"}`,
      code: "content.unsupported",
      errorKind: "permanent",
    };
  }
  if (kind === "pdf") {
    try {
      const { extractPdf } = await import("./pdf.ts");
      const doc = await extractPdf(bytes, finalUrl);
      return {
        ok: true,
        status: 200,
        requestedUrl: finalUrl,
        finalUrl,
        contentType,
        doc,
        thin: doc.blocks.every((b) => b.plain.trim().length === 0),
        pages: doc.pages,
      };
    } catch (err) {
      return {
        ok: false,
        kind: "unsupported",
        status: 200,
        requestedUrl: finalUrl,
        finalUrl,
        message: `PDF extraction failed: ${err instanceof Error ? err.message : String(err)}`,
        code: "content.pdf",
        errorKind: "permanent",
      };
    }
  }
  const text = decodeBytes(bytes, contentType);
  if (kind === "html") {
    const doc = extractHtml(text, finalUrl);
    const plainLength = doc.blocks.reduce((sum, block) => sum + block.plain.length, 0);
    const hasScript = /<script\b/i.test(text);
    const thin = plainLength < 15 || (hasScript && plainLength < 120);
    return { ok: true, status: 200, requestedUrl: finalUrl, finalUrl, contentType, doc, thin };
  }
  if (kind === "json") {
    let rendered = text;
    try {
      rendered = JSON.stringify(JSON.parse(text), null, 2);
    } catch {}
    const doc = rawDocument(rendered, finalUrl, "Json");
    return { ok: true, status: 200, requestedUrl: finalUrl, finalUrl, contentType, doc, thin: rendered.trim().length === 0 };
  }
  if (kind === "feed") {
    try {
      const doc = extractFeed(text, finalUrl);
      return {
        ok: true,
        status: 200,
        requestedUrl: finalUrl,
        finalUrl,
        contentType,
        doc,
        thin: doc.blocks.length <= 1,
      };
    } catch {
      const doc = rawDocument(text, finalUrl, "Text");
      return { ok: true, status: 200, requestedUrl: finalUrl, finalUrl, contentType, doc, thin: text.trim().length === 0 };
    }
  }
  const doc = rawDocument(text, finalUrl, "Text");
  return { ok: true, status: 200, requestedUrl: finalUrl, finalUrl, contentType, doc, thin: text.trim().length === 0 };
}

export async function fetchDocument(url: string, options: FetchOptions): Promise<FetchOutcome> {
  const requestedUrl = url;
  const controller = new AbortController();
  let timedOut = false;
  const deadline = Math.max(1, Math.floor(options.deadlineMs));
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deadline);
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    const headers: Record<string, string> = {
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.5",
      "accept-encoding": "gzip, deflate, br",
      "accept-language": options.lang ? `${options.lang},en;q=0.8` : "en-US,en;q=0.9",
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 pi-web/0.1",
    };
    const response = await fetch(url, { redirect: "follow", signal: controller.signal, headers });
    const finalUrl = response.url || url;
    if (!response.ok) {
      const error = errorKindForStatus(response.status);
      try {
        await response.body?.cancel();
      } catch {}
      return {
        ok: false,
        kind: "http",
        status: response.status,
        requestedUrl,
        finalUrl,
        message:
          response.status === 401 || response.status === 403
            ? `forbidden: ${url} returned HTTP ${response.status} (${error.verdict})`
            : response.status === 404
              ? `not found: ${url} returned HTTP 404`
              : response.status >= 500
                ? `server error: ${url} returned HTTP ${response.status}`
                : `${url} returned HTTP ${response.status}`,
        code: response.status === 404 ? "content.notfound" : response.status >= 500 ? "server.error" : "http.status",
        verdict: error.verdict,
        errorKind: error.errorKind,
      };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    const parsed = await parseResponse(bytes, contentType, finalUrl);
    if (parsed.ok) {
      parsed.requestedUrl = requestedUrl;
      return parsed;
    }
    parsed.requestedUrl = requestedUrl;
    return parsed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
    if (timedOut) {
      return {
        ok: false,
        kind: "timeout",
        status: 0,
        requestedUrl,
        finalUrl: requestedUrl,
        message: `request timed out after ${deadline}ms`,
        code: "network.timeout",
        fetchError: "timeout",
        errorKind: "transient",
      };
    }
    if (options.signal?.aborted) {
      return {
        ok: false,
        kind: "network",
        status: 0,
        requestedUrl,
        finalUrl: requestedUrl,
        message: "cancelled",
        code: "network.cancelled",
        errorKind: "transient",
      };
    }
    const detail = cause?.code || cause?.message || message;
    const reset = /ECONNRESET|socket|closed before message|UND_ERR_SOCKET/i.test(detail);
    return {
      ok: false,
      kind: "network",
      status: 0,
      requestedUrl,
      finalUrl: requestedUrl,
      message: reset
        ? `HTTP protocol error: connection closed before message completed (${detail})`
        : `network failure: ${message}${detail && detail !== message ? ` (${detail})` : ""}`,
      code: "network.http",
      fetchError: reset ? "protocol" : "network",
      errorKind: "transient",
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
