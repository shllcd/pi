import os from "node:os";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { isCrawlMode, runCrawl, type CrawlInput } from "./crawl.ts";
import {
  buildSections,
  renderBody,
  renderFocus,
  renderMustContain,
  renderSection,
  renderToc,
  truncateBody,
  type ExtractedDocument,
} from "./document.ts";
import { searchWeb, SEARCH_INTENTS, type SearchInput, type SearchOutcome, type SearchSuccess } from "./search.ts";
import { fetchDocument, type FetchOutcome } from "./web.ts";

interface FetchArgs {
  url?: string | string[];
  must_contain?: string | string[];
  focus?: string;
  toc?: boolean;
  section?: string;
  offset?: number;
  max_chars?: number;
  links?: boolean | "urls" | "handles";
  lang?: string;
  since_last?: boolean;
  image_text?: boolean;
  transcript?: boolean | string;
  tier2?: "auto" | "off" | "force";
  replay_contract?: "auto" | "off";
  deadline_ms?: number;
}

function unsupported(capability: string): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError: true;
} {
  const text = `[meta] ${JSON.stringify({ ok: false, error: "unsupported", capability, content_ok: false })}\n\nUnsupported capability: ${capability}. This pure JavaScript pi-web slice does not implement it.`;
  return { content: [{ type: "text", text }], details: { ok: false, unsupported: capability }, isError: true };
}

function validateUnsupported(args: FetchArgs): ReturnType<typeof unsupported> | null {
  if (args.image_text) return unsupported("image_text/OCR");
  if (args.transcript !== undefined && args.transcript !== false) return unsupported("transcript");
  if (args.since_last) return unsupported("since_last");
  if (args.tier2 === "force") return unsupported("tier2=force browser rendering");
  if (args.tier2 !== undefined && args.tier2 !== "auto" && args.tier2 !== "off") return unsupported(`tier2=${String(args.tier2)}`);
  if (args.links === "handles") return unsupported("links=handles session handles");
  if (args.replay_contract !== undefined && args.replay_contract !== "auto" && args.replay_contract !== "off") {
    return unsupported(`replay_contract=${String(args.replay_contract)}`);
  }
  return null;
}

function failureResult(outcome: Extract<FetchOutcome, { ok: false }>, requestedUrl: string) {
  const meta: Record<string, unknown> = {
    ok: false,
    url: requestedUrl,
    status: outcome.status,
    code: outcome.code,
    content_ok: false,
    read_status: outcome.kind === "timeout" ? "timeout" : outcome.kind === "network" ? "error" : "error",
    content_complete: false,
  };
  if (outcome.verdict) meta.verdict = outcome.verdict;
  if (outcome.errorKind) meta.errorKind = outcome.errorKind;
  if (outcome.fetchError) meta.fetch_error = outcome.fetchError;
  if (outcome.finalUrl && outcome.finalUrl !== requestedUrl) meta.final_url = outcome.finalUrl;
  const next =
    outcome.kind === "timeout"
      ? "The request exceeded its deadline; retry later or raise deadline_ms."
      : outcome.kind === "network"
        ? "Network failure; retry later or check connectivity."
        : outcome.kind === "http" && (outcome.status === 401 || outcome.status === 403)
          ? "Access is defended or requires authentication; no credential bypass is attempted."
          : "The origin returned an error or unsupported content; check the URL or choose another source.";
  const text = `[meta] ${JSON.stringify(meta)}\n\n${outcome.message}\n\nNext action: ${next}`;
  return {
    content: [{ type: "text" as const, text }],
    details: { ok: false, url: requestedUrl, status: outcome.status, code: outcome.code },
    isError: outcome.kind === "unsupported",
  };
}

function renderFailure(outcome: Extract<FetchOutcome, { ok: false }>, requestedUrl: string) {
  const rendered = failureResult(outcome, requestedUrl);
  return { ...rendered, resultText: rendered.content[0].text };
}

function successResult(
  outcome: Extract<FetchOutcome, { ok: true }>,
  args: FetchArgs,
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError: boolean; success: boolean } {
  const doc: ExtractedDocument = outcome.doc;
  const requestedUrl = outcome.requestedUrl;
  if (outcome.thin) {
    const meta: Record<string, unknown> = {
      ok: false,
      url: requestedUrl,
      status: outcome.status,
      verdict: "Incomplete",
      content_ok: false,
      read_status: "thin",
      content_complete: false,
      thin: true,
      reason: "response contained no readable content (JavaScript shell or empty document)",
      next_action:
        "This pure JavaScript slice does not run a browser or execute page scripts; use a browser-capable source if rendered content is required.",
    };
    if (outcome.finalUrl && outcome.finalUrl !== requestedUrl) meta.final_url = outcome.finalUrl;
    if (args.tier2 === "force") meta.tier2 = "unsupported";
    const text = `[meta] ${JSON.stringify(meta)}\n\nIncomplete: no readable content was present in the HTTP response. This pure JavaScript slice does not execute page scripts or launch a browser.`;
    return {
      content: [{ type: "text", text }],
      details: { ok: false, url: requestedUrl, status: outcome.status, thin: true },
      isError: false,
      success: false,
    };
  }
  const links = args.links === true || args.links === "urls";
  let body = "";
  const metaExtra: Record<string, unknown> = {};
  let readStatus = "content";
  if (args.must_contain !== undefined) {
    const result = renderMustContain(doc, args.must_contain, args.section);
    body = result.body;
    readStatus = "probe";
    metaExtra.must_contain = { verdict: result.verdict, found: result.found, of: result.total };
  } else if (args.focus !== undefined && args.focus.trim()) {
    body = renderFocus(doc, args.focus);
    readStatus = "focus";
    metaExtra.focus = { query: args.focus };
  } else if (args.toc) {
    body = renderToc(doc);
    readStatus = "outline";
    metaExtra.sections = buildSections(doc).outline.length;
  } else if (args.section !== undefined && args.section.trim()) {
    const result = renderSection(doc, args.section);
    body = result.body;
    readStatus = "section";
    metaExtra.section = result.sectionId;
  } else {
    body = renderBody(doc, { links });
  }
  const maxChars = Number.isFinite(args.max_chars) ? Math.max(200, Math.min(1048576, Number(args.max_chars))) : 16000;
  const offset = Number.isFinite(args.offset) ? Math.max(0, Math.floor(Number(args.offset))) : 0;
  const truncated = truncateBody(body, maxChars, offset);
  const meta: Record<string, unknown> = {
    ok: true,
    url: requestedUrl,
    status: outcome.status,
    content_ok: true,
    content_kind: doc.contentKind,
    read_status: readStatus,
    content_complete: truncated.complete,
    changed: "new",
  };
  if (outcome.finalUrl && outcome.finalUrl !== requestedUrl) meta.final_url = outcome.finalUrl;
  if (doc.lang) meta.lang = doc.lang;
  if (outcome.pages !== undefined) meta.pdf = { pages: outcome.pages, ocr_pages: 0 };
  if (truncated.nextOffset !== null) {
    meta.next_offset = truncated.nextOffset;
    meta.next_action = `continue with offset=${truncated.nextOffset}, or start a new read with focus or toc=true`;
  }
  Object.assign(meta, metaExtra);
  const text = `[meta] ${JSON.stringify(meta)}\n\n${truncated.text}`;
  return {
    content: [{ type: "text", text }],
    details: {
      ok: true,
      url: requestedUrl,
      status: outcome.status,
      content_kind: doc.contentKind,
      read_status: readStatus,
      chars: text.length,
    },
    isError: false,
    success: true,
  };
}

async function handleBatch(
  urls: string[],
  args: FetchArgs,
  signal: AbortSignal | undefined,
  maxChars: number,
  deadlineMs: number,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError: boolean }> {
  const hasView =
    args.toc ||
    args.section !== undefined ||
    args.focus !== undefined ||
    args.must_contain !== undefined ||
    (args.offset !== undefined && args.offset > 0);
  if (hasView) return unsupported("views on batch url arrays");
  const outcomes = await Promise.all(urls.map((url) => fetchDocument(url, { deadlineMs, lang: args.lang, signal })));
  const links = args.links === true || args.links === "urls";
  const successCount = outcomes.filter((o) => o.ok && !o.thin).length;
  const perBudget = Math.max(200, Math.floor(maxChars / Math.max(1, urls.length)));
  const bodies: string[] = [];
  const urlMeta: Array<Record<string, unknown>> = [];
  let anyOk = false;
  let allOk = true;
  for (let i = 0; i < urls.length; i++) {
    const outcome = outcomes[i];
    if (!outcome.ok) {
      allOk = false;
      urlMeta.push({ url: urls[i], ok: false, status: outcome.status, code: outcome.code, message: outcome.message });
      bodies.push(`## ${urls[i]}\n\n${outcome.message}`);
      continue;
    }
    if (outcome.thin) {
      allOk = false;
      urlMeta.push({ url: urls[i], ok: false, status: outcome.status, thin: true, verdict: "Incomplete" });
      bodies.push(`## ${urls[i]}\n\nIncomplete: no readable content (scripts or empty document).`);
      continue;
    }
    anyOk = true;
    const full = renderBody(outcome.doc, { links });
    const truncated = truncateBody(full, perBudget, 0);
    const item: Record<string, unknown> = {
      url: urls[i],
      ok: true,
      status: outcome.status,
      content_kind: outcome.doc.contentKind,
      chars: truncated.text.length,
    };
    if (truncated.nextOffset !== null) item.next_offset = truncated.nextOffset;
    urlMeta.push(item);
    bodies.push(`## ${urls[i]}\n\n${truncated.text}`);
  }
  const meta = {
    ok: anyOk && allOk,
    url: urls,
    batch: true,
    content_ok: anyOk,
    content_kind: successCount ? "Batch" : "Error",
    read_status: anyOk ? "content" : "error",
    content_complete: urlMeta.every((item) => !item.next_offset),
    changed: "new",
    results: urlMeta,
  };
  const text = `[meta] ${JSON.stringify(meta)}\n\n${bodies.join("\n\n---\n\n")}`;
  return {
    content: [{ type: "text", text }],
    details: { ok: anyOk && allOk, batch: true, urls: urls.length, results: urlMeta },
    isError: !anyOk,
  };
}

function renderHiddenResult(
  result: { content: Array<{ type: string; text?: string }> },
  state: { expanded: boolean; isPartial: boolean },
  theme: { fg: (color: "warning" | "error" | "toolOutput", text: string) => string },
  context: { isError: boolean },
  pendingLabel: string,
) {
  if (state.isPartial) return new Text(theme.fg("warning", pendingLabel), 0, 0);
  if (!state.expanded) return new Text("", 0, 0);
  const text = result.content.find((block) => block.type === "text");
  if (!text || !text.text) return new Text("", 0, 0);
  return new Text(`\n${theme.fg(context.isError ? "error" : "toolOutput", text.text)}`, 0, 0);
}

function searchSuccessResult(outcome: SearchSuccess, readCount: number) {
  const readRequests = Math.min(3, Math.max(0, readCount));
  const meta: Record<string, unknown> = {
    ok: true,
    provider: "keyless",
    provider_id: outcome.providers.map((item) => item.id).join("+") || "none",
    query: outcome.query,
    queries: outcome.queries,
    intent: outcome.intent,
    requested_results: outcome.requested_results,
    returned_results: outcome.results.length,
    filled: outcome.results.length >= outcome.requested_results,
    underfilled: outcome.results.length < outcome.requested_results,
    degraded: outcome.failures.length > 0 || outcome.results.length < outcome.requested_results,
    confidence: outcome.results.length >= outcome.requested_results && outcome.failures.length === 0 ? "medium" : "low",
    sources: outcome.providers.map((item) => ({
      id: item.id,
      items: item.items,
      status: "ok",
      answered: item.answered_queries,
    })),
    results: outcome.results.map((item) => ({
      rank: item.rank,
      url: item.url,
      title: item.title,
      source_id: item.source_id,
      source_type: "web",
    })),
  };
  if (outcome.lang) meta.lang = outcome.lang;
  if (outcome.failures.length) meta.query_failures = outcome.failures;
  if (readRequests > 0) {
    meta.read = outcome.results.slice(0, readRequests).map((item) => ({
      rank: item.rank,
      url: item.url,
      status: item.read_status || "not-read",
    }));
  }
  if (outcome.read_failures.length) meta.read_failures = outcome.read_failures;
  const lines = ["# Search results"];
  if (!outcome.results.length) lines.push("", "No results.");
  for (const item of outcome.results) {
    const title = item.title.replaceAll("[", "\\[").replaceAll("]", "\\]");
    lines.push(`${item.rank}. [${title}](${item.url})`);
    if (item.snippet) lines.push(`   ${item.snippet}`);
    if (item.page) lines.push(`   page: ${item.page}`);
    else if (item.read_status && item.read_status !== "content" && item.read_status !== "not-read") {
      lines.push(`   page: *[${item.read_status}]*`);
    }
  }
  const text = `[meta] ${JSON.stringify(meta)}\n\n${lines.join("\n")}`;
  return {
    content: [{ type: "text" as const, text }],
    details: meta,
    isError: false,
  };
}

function searchFailureResult(outcome: Extract<SearchOutcome, { ok: false }>) {
  const meta: Record<string, unknown> = {
    ok: false,
    error: outcome.kind,
    code: outcome.code,
    message: outcome.message,
  };
  if (outcome.status !== undefined) meta.status = outcome.status;
  if (outcome.attempts?.length) meta.attempts = outcome.attempts;
  const next =
    outcome.kind === "timeout"
      ? "Retry with a larger deadline_ms or fewer query_variants."
      : outcome.kind === "blocked"
        ? "The keyless search provider returned a bot challenge; retry later or use another source."
        : outcome.kind === "network"
          ? "Check connectivity and retry."
          : outcome.kind === "http"
            ? "The search provider returned an HTTP error; retry later."
            : "Check the query arguments and retry.";
  const text = `[meta] ${JSON.stringify(meta)}\n\n${outcome.message}\n\nNext action: ${next}`;
  return {
    content: [{ type: "text" as const, text }],
    details: meta,
    isError: outcome.kind === "invalid",
  };
}

function resolveStateDir(): string {
  const configured = process.env.PI_WEB_STATE_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".cache", "pi-web");
}

export default function (pi: ExtensionAPI) {
  const stateDir = resolveStateDir();
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Read a URL (or up to 12 URLs) as clean Markdown, or a requested view. Supports HTML, plain text/Markdown, JSON, RSS/Atom feeds, PDFs, redirects, compression, max_chars/offset, toc, section, focus, must_contain, links urls. Separate tools provide web_search and web_crawl. Unsupported here and reported explicitly: web_screenshot, OCR image_text, transcripts, since_last, links handles, browser rendering tier2=force. Pure JavaScript; no native helper processes.",
    parameters: Type.Object({
      url: Type.Union([Type.String(), Type.Array(Type.String(), { maxItems: 12 })]),
      must_contain: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String(), { maxItems: 8 })])),
      focus: Type.Optional(Type.String()),
      toc: Type.Optional(Type.Boolean()),
      section: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer()),
      max_chars: Type.Optional(Type.Integer()),
      links: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("urls"), Type.Literal("handles")])),
      lang: Type.Optional(Type.String()),
      since_last: Type.Optional(Type.Boolean()),
      image_text: Type.Optional(Type.Boolean()),
      transcript: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
      tier2: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("off"), Type.Literal("force")])),
      replay_contract: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("off")])),
      deadline_ms: Type.Optional(Type.Integer()),
    }),
    renderCall(args, theme) {
      const rawUrl = args?.url;
      const target =
        typeof rawUrl === "string"
          ? rawUrl
          : Array.isArray(rawUrl)
            ? rawUrl.length === 1
              ? String(rawUrl[0])
              : `${rawUrl.length} URLs`
            : "...";
      return new Text(`${theme.fg("toolTitle", theme.bold("web_fetch"))} ${theme.fg("accent", target)}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      return renderHiddenResult(result, { expanded, isPartial }, theme, context, "Fetching...");
    },
    async execute(_toolCallId, rawParams, signal) {
      const args = (rawParams || {}) as FetchArgs;
      const invalid = validateUnsupported(args);
      if (invalid) return invalid;
      const rawUrls = Array.isArray(args.url) ? args.url : [args.url];
      const urls = rawUrls.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
      if (!urls.length) return unsupported("missing url");
      const deadlineMs = Number.isFinite(args.deadline_ms) ? Math.max(1, Math.min(600000, Number(args.deadline_ms))) : 30000;
      const maxChars = Number.isFinite(args.max_chars) ? Math.max(200, Math.min(1048576, Number(args.max_chars))) : 16000;
      if (args.links === "handles") return unsupported("links=handles session handles");
      if (urls.length > 1) {
        return handleBatch(urls, args, signal, maxChars, deadlineMs);
      }
      const url = urls[0];
      const outcome = await fetchDocument(url, { deadlineMs, lang: args.lang, signal });
      if (!outcome.ok) {
        const rendered = renderFailure(outcome, url);
        return { content: rendered.content, details: rendered.details, isError: rendered.isError };
      }
      const rendered = successResult(outcome, args);
      return { content: rendered.content, details: rendered.details, isError: rendered.isError };
    },
  });

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Find ranked web sources with evidence snippets using keyless DuckDuckGo HTML/Lite search with Bing RSS fallback; no API key or account required. Returns citation URLs directly usable with web_fetch. Supports query_variants (max 2), lang, max_results (default 7, max 12), read=1..3 top page excerpts within deadline_ms, intent (auto/web/code/paper/news/entity; image unsupported), deadline_ms. General web coverage; first-party vertical indices and contact_sheet are unsupported here and reported explicitly. Pure JavaScript; no native helper processes.",
    parameters: Type.Object({
      query: Type.String(),
      query_variants: Type.Optional(Type.Array(Type.String(), { maxItems: 2 })),
      lang: Type.Optional(Type.String()),
      max_results: Type.Optional(Type.Integer()),
      deadline_ms: Type.Optional(Type.Integer()),
      read: Type.Optional(Type.Integer()),
      intent: Type.Optional(
        Type.Union([
          Type.Literal("auto"),
          Type.Literal("web"),
          Type.Literal("code"),
          Type.Literal("paper"),
          Type.Literal("news"),
          Type.Literal("entity"),
          Type.Literal("image"),
        ]),
      ),
      contact_sheet: Type.Optional(Type.Boolean()),
    }),
    renderCall(args, theme) {
      const query = typeof args?.query === "string" ? args.query : "...";
      return new Text(`${theme.fg("toolTitle", theme.bold("web_search"))} ${theme.fg("accent", query)}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      return renderHiddenResult(result, { expanded, isPartial }, theme, context, "Searching...");
    },
    async execute(_toolCallId, rawParams, signal) {
      const input = (rawParams || {}) as SearchInput;
      const intent = input.intent || "auto";
      if (!SEARCH_INTENTS.includes(intent)) return unsupported(`web_search intent=${String(intent)}`);
      if (intent === "image") return unsupported("web_search intent=image");
      if (input.contact_sheet) return unsupported("web_search contact_sheet");
      const outcome = await searchWeb(input, signal);
      if (!outcome.ok) {
        const failure = searchFailureResult(outcome);
        return { content: failure.content, details: failure.details, isError: failure.isError };
      }
      const readCount = Number.isFinite(input.read) ? Math.min(3, Math.max(0, Math.floor(Number(input.read)))) : 0;
      const success = searchSuccessResult(outcome, readCount);
      return { content: success.content, details: success.details, isError: success.isError };
    },
  });

  pi.registerTool({
    name: "web_crawl",
    label: "Web Crawl",
    description:
      "Crawl a known site into a bounded digest with page cards and pN handles. Modes: full (default plan+execute digest), map (site model without page digests), plan (candidate pages with reasons/sections/cost plus optional explain table), run (execute and persist a resumable job), get (read stored pN page with section/offset/focus, no network), diff (compare inventory/fingerprints, refresh revalidates warm dossier), sites (list dossiers), forget (remove dossier by host/url). Supports focus, max_pages (default 10, cap 200), max_depth, max_total_chars, per_page_max, include_paths/exclude_paths globs, same_host, respect_robots, deadline_s, resume, since_last, dataset JSONL. Pure JavaScript; no browser or native helper processes; JavaScript-only pages are reported incomplete. Job and dossier state is local JSON under PI_WEB_STATE_DIR (default ~/.cache/pi-web).",
    parameters: Type.Object({
      url: Type.Optional(Type.String()),
      mode: Type.Optional(
        Type.Union([
          Type.Literal("full"),
          Type.Literal("map"),
          Type.Literal("plan"),
          Type.Literal("run"),
          Type.Literal("get"),
          Type.Literal("diff"),
          Type.Literal("sites"),
          Type.Literal("forget"),
        ]),
      ),
      explain: Type.Optional(Type.Boolean()),
      focus: Type.Optional(Type.String()),
      refresh: Type.Optional(Type.Boolean()),
      handle: Type.Optional(Type.String()),
      job: Type.Optional(Type.String()),
      section: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer()),
      host: Type.Optional(Type.String()),
      max_pages: Type.Optional(Type.Integer()),
      map_limit: Type.Optional(Type.Integer()),
      max_depth: Type.Optional(Type.Integer()),
      max_total_chars: Type.Optional(Type.Integer()),
      per_page_max: Type.Optional(Type.Integer()),
      include_paths: Type.Optional(Type.Array(Type.String())),
      exclude_paths: Type.Optional(Type.Array(Type.String())),
      same_host: Type.Optional(Type.Boolean()),
      respect_robots: Type.Optional(Type.Boolean()),
      deadline_s: Type.Optional(Type.Integer()),
      since_last: Type.Optional(Type.Boolean()),
      dataset: Type.Optional(Type.Boolean()),
      resume: Type.Optional(Type.String()),
    }),
    renderCall(args, theme) {
      const mode = typeof args?.mode === "string" ? args.mode : undefined;
      let target = "...";
      if (typeof args?.resume === "string" && args.resume) target = `resume ${args.resume}`;
      else if (typeof args?.url === "string" && args.url) target = args.url;
      else if (typeof args?.handle === "string" && args.handle) target = args.handle;
      else if (typeof args?.host === "string" && args.host) target = args.host;
      else if (typeof args?.job === "string" && args.job) target = args.job;
      const prefix = mode && mode !== "full" ? `${mode} ` : "";
      return new Text(`${theme.fg("toolTitle", theme.bold("web_crawl"))} ${theme.fg("accent", `${prefix}${target}`)}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      return renderHiddenResult(result, { expanded, isPartial }, theme, context, "Crawling...");
    },
    async execute(_toolCallId, rawParams, signal) {
      const input = (rawParams || {}) as CrawlInput;
      if (input.mode !== undefined && !isCrawlMode(input.mode)) return unsupported(`web_crawl mode=${String(input.mode)}`);
      const outcome = await runCrawl(input, { stateDir, signal });
      const text = `[meta] ${JSON.stringify(outcome.meta)}\n\n${outcome.body}`;
      return {
        content: [{ type: "text" as const, text }],
        details: outcome.meta,
        isError: outcome.isError,
      };
    },
  });
}
