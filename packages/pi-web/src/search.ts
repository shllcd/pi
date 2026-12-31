import { parseDocument } from "htmlparser2";

import { normalizeMatchText } from "./document.ts";
import { extractTextFromHtmlFragment } from "./html.ts";
import { fetchDocument, type FetchOutcome } from "./web.ts";

export const SEARCH_INTENTS = ["auto", "web", "code", "paper", "news", "entity", "image"] as const;
export type SearchIntent = (typeof SEARCH_INTENTS)[number];

export interface SearchInput {
  query: string;
  query_variants?: string[];
  lang?: string;
  max_results?: number;
  deadline_ms?: number;
  read?: number;
  intent?: SearchIntent;
  contact_sheet?: boolean;
}

export interface SearchResult {
  rank: number;
  title: string;
  url: string;
  snippet: string;
  source_id: string;
  page?: string;
  read_status?: string;
}

export interface SearchAttempt {
  provider: string;
  code: string;
  message: string;
}

export interface SearchFailure {
  ok: false;
  code: string;
  kind: "timeout" | "network" | "http" | "blocked" | "invalid";
  message: string;
  status?: number;
  attempts?: SearchAttempt[];
}

export interface SearchSuccess {
  ok: true;
  query: string;
  queries: string[];
  intent: SearchIntent;
  lang: string | null;
  requested_results: number;
  results: SearchResult[];
  providers: Array<{ id: string; items: number; answered_queries: number }>;
  failures: Array<{ query: string; code: string; message: string; attempts?: SearchAttempt[] }>;
  read_failures: Array<{ rank: number; url: string; code: string; message: string }>;
}

export type SearchOutcome = SearchSuccess | SearchFailure;

interface DomNode {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
  parent?: DomNode | null;
}

interface RawResult {
  title: string;
  url: string;
  snippet: string;
}

type ProviderId = "duckduckgo-html" | "duckduckgo-lite" | "bing-rss";

interface ProviderSuccess {
  ok: true;
  provider: ProviderId;
  status: number;
  results: RawResult[];
}

interface ProviderFailure {
  ok: false;
  provider: ProviderId;
  kind: "timeout" | "network" | "http" | "blocked" | "empty";
  code: string;
  message: string;
  status?: number;
}

type ProviderOutcome = ProviderSuccess | ProviderFailure;

type PageFetch = { ok: true; provider: ProviderId; status: number; results: RawResult[] } | (SearchFailure & { attempts: SearchAttempt[] });

const SEARCH_PROVIDERS: ProviderId[] = ["duckduckgo-html", "duckduckgo-lite", "bing-rss"];
const SEARCH_PROVIDER_TIMEOUT_MS = 8000;

function isTag(node: DomNode): boolean {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function classes(node: DomNode): string[] {
  return (node.attribs?.class || "").split(/\s+/).filter(Boolean);
}

function hasClass(node: DomNode, name: string): boolean {
  return classes(node).includes(name);
}

function textOf(node: DomNode | null | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.data || "";
  const children = node.children || [];
  return children.map(textOf).join("");
}

function walk(node: DomNode, visit: (node: DomNode) => void): void {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function findFirst(node: DomNode, predicate: (node: DomNode) => boolean): DomNode | null {
  let found: DomNode | null = null;
  walk(node, (candidate) => {
    if (!found && predicate(candidate)) found = candidate;
  });
  return found;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function decodeResultUrl(href: string, baseUrl: string): string | null {
  let raw = href.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw, baseUrl);
  } catch {
    return null;
  }
  if (parsed.hostname.endsWith("duckduckgo.com") && parsed.pathname.startsWith("/l/")) {
    const target = parsed.searchParams.get("uddg");
    if (!target) return null;
    try {
      parsed = new URL(target);
    } catch {
      return null;
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.hostname.endsWith("duckduckgo.com")) return null;
  parsed.hash = "";
  return parsed.href;
}

export function parseDuckDuckGoResults(html: string, baseUrl: string): RawResult[] {
  const doc = parseDocument(html, { decodeEntities: true }) as unknown as DomNode;
  const results: RawResult[] = [];
  const seen = new Set<string>();
  walk(doc, (node) => {
    if (!isTag(node) || !hasClass(node, "result")) return;
    if (hasClass(node, "result--ad")) return;
    const link = findFirst(node, (child) => isTag(child) && child.name === "a" && hasClass(child, "result__a"));
    if (!link?.attribs?.href) return;
    const url = decodeResultUrl(link.attribs.href, baseUrl);
    if (!url || seen.has(url)) return;
    const title = normalizeText(textOf(link));
    if (!title) return;
    const snippetNode = findFirst(node, (child) => isTag(child) && hasClass(child, "result__snippet"));
    const snippet = normalizeText(snippetNode ? textOf(snippetNode) : "");
    seen.add(url);
    results.push({ title, url, snippet });
  });
  return results;
}

export function parseDuckDuckGoLite(html: string, baseUrl: string): RawResult[] {
  const doc = parseDocument(html, { decodeEntities: true }) as unknown as DomNode;
  const results: RawResult[] = [];
  const seen = new Set<string>();
  let current: RawResult | null = null;
  let awaitingSnippet = false;
  walk(doc, (node) => {
    if (!isTag(node)) return;
    if (node.name === "a" && hasClass(node, "result-link")) {
      const href = node.attribs?.href;
      if (!href) return;
      const url = decodeResultUrl(href, baseUrl);
      const title = normalizeText(textOf(node));
      if (!url || !title || seen.has(url)) {
        current = null;
        awaitingSnippet = false;
        return;
      }
      seen.add(url);
      current = { title, url, snippet: "" };
      results.push(current);
      awaitingSnippet = true;
      return;
    }
    if (awaitingSnippet && current && hasClass(node, "result-snippet")) {
      current.snippet = normalizeText(textOf(node));
      awaitingSnippet = false;
    }
  });
  return results;
}

function xmlTagText(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
  if (!match) return "";
  return match[1]
    .replace(/^\s*<!\[CDATA\[/, "")
    .replace(/\]\]>\s*$/, "")
    .trim();
}

export function parseBingRssResults(xml: string): RawResult[] {
  const results: RawResult[] = [];
  const seen = new Set<string>();
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml))) {
    const block = match[1];
    const title = normalizeText(extractTextFromHtmlFragment(xmlTagText(block, "title")));
    const urlText = normalizeText(extractTextFromHtmlFragment(xmlTagText(block, "link")));
    const snippet = normalizeText(extractTextFromHtmlFragment(xmlTagText(block, "description")));
    if (!title || !urlText) continue;
    let url: URL;
    try {
      url = new URL(urlText);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    results.push({ title, url: url.href, snippet });
  }
  return results;
}

function freshnessFilter(query: string, intent: SearchIntent): string | null {
  if (intent === "news") return "w";
  if (/\b(this week|past week|last week)\b/i.test(query)) return "w";
  if (/\b(this month|past month|last month)\b/i.test(query)) return "m";
  if (/\b(this year|past year|last year)\b/i.test(query)) return "y";
  return null;
}

function ddgUrl(base: string, query: string, lang: string | undefined, intent: SearchIntent): string {
  const url = new URL(base);
  url.searchParams.set("q", query);
  const region = lang && lang.includes("-") ? lang.split("-").reverse().join("-").toLowerCase() : null;
  if (region) url.searchParams.set("kl", region);
  const df = freshnessFilter(query, intent);
  if (df) url.searchParams.set("df", df);
  return url.href;
}

function bingUrl(query: string, lang: string | undefined): string {
  const url = new URL("https://www.bing.com/search");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "rss");
  const primary = lang ? lang.split("-")[0] : "en";
  url.searchParams.set("setlang", primary);
  return url.href;
}

async function fetchProvider(
  provider: ProviderId,
  query: string,
  lang: string | undefined,
  intent: SearchIntent,
  deadlineAt: number,
  signal: AbortSignal | undefined,
): Promise<ProviderOutcome> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    return {
      ok: false,
      provider,
      kind: "timeout",
      code: "search.timeout",
      message: "search deadline exceeded",
    };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.min(remaining, SEARCH_PROVIDER_TIMEOUT_MS),
  );
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const target =
    provider === "duckduckgo-html"
      ? ddgUrl("https://html.duckduckgo.com/html/", query, lang, intent)
      : provider === "duckduckgo-lite"
        ? ddgUrl("https://lite.duckduckgo.com/lite/", query, lang, intent)
        : bingUrl(query, lang);
  const isHtml = provider !== "bing-rss";
  try {
    const response = await fetch(target, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        accept:
          provider === "duckduckgo-html"
            ? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5"
            : "application/rss+xml,application/xml;q=0.9,text/xml;q=0.8,*/*;q=0.5",
        "accept-language": lang ? `${lang},en;q=0.8` : "en-US,en;q=0.9",
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 pi-web/0.1",
      },
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        provider,
        kind: "http",
        status: response.status,
        code: "search.http",
        message: `${provider} returned HTTP ${response.status}`,
      };
    }
    const results =
      provider === "duckduckgo-html"
        ? parseDuckDuckGoResults(text, target)
        : provider === "duckduckgo-lite"
          ? parseDuckDuckGoLite(text, target)
          : parseBingRssResults(text);
    if (!results.length && isHtml && /\b(anomaly|captcha|verify you are human|not a bot)\b/i.test(text)) {
      return {
        ok: false,
        provider,
        kind: "blocked",
        status: response.status,
        code: "search.blocked",
        message: `${provider} returned a bot challenge instead of results`,
      };
    }
    return { ok: true, provider, status: response.status, results };
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        provider,
        kind: "timeout",
        code: "search.timeout",
        message: `${provider} request exceeded its deadline`,
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        provider,
        kind: "network",
        code: "search.cancelled",
        message: "search cancelled",
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      provider,
      kind: "network",
      code: "search.network",
      message: `${provider} network failure: ${detail}`,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function fetchSearchPage(
  query: string,
  lang: string | undefined,
  intent: SearchIntent,
  deadlineAt: number,
  signal: AbortSignal | undefined,
): Promise<PageFetch> {
  const attempts: SearchAttempt[] = [];
  let lastEmpty: ProviderSuccess | null = null;
  for (const provider of SEARCH_PROVIDERS) {
    if (Date.now() >= deadlineAt) {
      attempts.push({ provider, code: "search.timeout", message: "search deadline exceeded" });
      break;
    }
    const outcome = await fetchProvider(provider, query, lang, intent, deadlineAt, signal);
    if (outcome.ok) {
      if (outcome.results.length > 0) {
        return { ok: true, provider: outcome.provider, status: outcome.status, results: outcome.results };
      }
      lastEmpty = outcome;
      attempts.push({ provider, code: "search.empty", message: `${provider} returned no results` });
      continue;
    }
    attempts.push({ provider, code: outcome.code, message: outcome.message });
  }
  if (lastEmpty && attempts.every((attempt) => attempt.code === "search.empty")) {
    return { ok: true, provider: lastEmpty.provider, status: lastEmpty.status, results: [] };
  }
  const kind = attempts.some((attempt) => attempt.code === "search.timeout")
    ? "timeout"
    : attempts.some((attempt) => attempt.code === "search.blocked")
      ? "blocked"
      : attempts.some((attempt) => attempt.code === "search.http")
        ? "http"
        : "network";
  return {
    ok: false,
    kind,
    code: attempts.find((attempt) => attempt.code !== "search.empty")?.code || "search.empty",
    message: `all keyless search providers failed: ${attempts.map((attempt) => `${attempt.provider} (${attempt.code})`).join(", ")}`,
    attempts,
  };
}

function excerptFor(doc: { blocks: Array<{ plain: string; kind: string }> }, query: string, maxChars: number): string {
  const terms = [
    ...new Set(
      normalizeMatchText(query)
        .split(/\s+/)
        .filter((word) => word.length >= 3),
    ),
  ];
  const scored = doc.blocks
    .filter((block) => block.kind !== "hr" && block.plain.trim())
    .map((block, index) => {
      const text = normalizeMatchText(block.plain);
      const score = terms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0);
      return { index, score, text: normalizeText(block.plain) };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 4)
    .sort((a, b) => a.index - b.index);
  const chosen = scored.length
    ? scored.map((item) => item.text).join(" ")
    : doc.blocks
        .map((block) => normalizeText(block.plain))
        .filter(Boolean)
        .join(" ");
  if (chosen.length <= maxChars) return chosen;
  return `${chosen.slice(0, maxChars - 1).trimEnd()}…`;
}

async function readPages(
  results: SearchResult[],
  query: string,
  readCount: number,
  deadlineAt: number,
  signal: AbortSignal | undefined,
  lang: string | undefined,
): Promise<{ failures: Array<{ rank: number; url: string; code: string; message: string }> }> {
  const targets = results.slice(0, Math.min(3, readCount));
  const failures: Array<{ rank: number; url: string; code: string; message: string }> = [];
  await Promise.all(
    targets.map(async (item) => {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        item.read_status = "timeout";
        failures.push({ rank: item.rank, url: item.url, code: "network.timeout", message: "read deadline exceeded" });
        return;
      }
      let outcome: FetchOutcome;
      try {
        outcome = await fetchDocument(item.url, { deadlineMs: remaining, lang, signal });
      } catch (err) {
        item.read_status = "error";
        failures.push({
          rank: item.rank,
          url: item.url,
          code: "read.error",
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (!outcome.ok) {
        item.read_status = outcome.kind === "timeout" ? "timeout" : "error";
        failures.push({ rank: item.rank, url: item.url, code: outcome.code, message: outcome.message });
        return;
      }
      if (outcome.thin) {
        item.read_status = "incomplete";
        item.page = "";
        return;
      }
      item.read_status = "content";
      item.page = excerptFor(outcome.doc, query, 900);
    }),
  );
  return { failures };
}

export async function searchWeb(input: SearchInput, signal?: AbortSignal): Promise<SearchOutcome> {
  const query = input.query.trim();
  if (!query) {
    return { ok: false, kind: "invalid", code: "search.invalid", message: "query must not be empty" };
  }
  const intent = input.intent || "auto";
  if (!SEARCH_INTENTS.includes(intent)) {
    return { ok: false, kind: "invalid", code: "search.invalid", message: `unknown intent: ${String(intent)}` };
  }
  if (intent === "image" || input.contact_sheet) {
    return {
      ok: false,
      kind: "invalid",
      code: "search.unsupported",
      message: "image search and contact_sheet are not supported by the keyless text search slice",
    };
  }
  const maxResults = Number.isFinite(input.max_results) ? Math.max(1, Math.min(12, Math.floor(Number(input.max_results)))) : 7;
  const readCount = Number.isFinite(input.read) ? Math.max(0, Math.min(3, Math.floor(Number(input.read)))) : 0;
  const deadlineMs = Number.isFinite(input.deadline_ms) ? Math.max(500, Math.min(600000, Math.floor(Number(input.deadline_ms)))) : 30000;
  const deadlineAt = Date.now() + deadlineMs;
  const variants = (input.query_variants || [])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .slice(0, 2);
  const queries = [query, ...variants];
  const lang = input.lang?.trim() || undefined;
  const fetched = await Promise.all(
    queries.map(async (item) => ({
      query: item,
      outcome: await fetchSearchPage(item, lang, intent, deadlineAt, signal),
    })),
  );
  const failures = fetched
    .filter((entry): entry is { query: string; outcome: Extract<PageFetch, { ok: false }> } => !entry.outcome.ok)
    .map((entry) => ({
      query: entry.query,
      code: entry.outcome.code,
      message: entry.outcome.message,
      attempts: entry.outcome.attempts,
    }));
  const successful = fetched.filter((entry): entry is { query: string; outcome: Extract<PageFetch, { ok: true }> } => entry.outcome.ok);
  if (!successful.length) {
    const failure = failures[0];
    const kind = failures.some((item) => item.code === "search.timeout")
      ? "timeout"
      : failures.some((item) => item.code === "search.blocked")
        ? "blocked"
        : failures.some((item) => item.code === "search.http")
          ? "http"
          : "network";
    return {
      ok: false,
      kind,
      code: failure?.code || "search.failed",
      message: failure?.message || "search failed",
      attempts: failure?.attempts,
    };
  }
  const merged: Array<RawResult & { source_id: ProviderId }> = [];
  const seen = new Set<string>();
  const deepest = Math.max(...successful.map((entry) => entry.outcome.results.length));
  for (let index = 0; index < deepest && merged.length < maxResults; index++) {
    for (const entry of successful) {
      const candidate = entry.outcome.results[index];
      if (!candidate || seen.has(candidate.url)) continue;
      seen.add(candidate.url);
      merged.push({ ...candidate, source_id: entry.outcome.provider });
      if (merged.length >= maxResults) break;
    }
  }
  const results: SearchResult[] = merged.map((item, index) => ({
    rank: index + 1,
    title: item.title,
    url: item.url,
    snippet: item.snippet,
    source_id: item.source_id,
  }));
  const providerMap = new Map<string, { items: number; answered_queries: number }>();
  for (const entry of successful) {
    const current = providerMap.get(entry.outcome.provider) || { items: 0, answered_queries: 0 };
    current.answered_queries += 1;
    providerMap.set(entry.outcome.provider, current);
  }
  for (const result of results) {
    const current = providerMap.get(result.source_id) || { items: 0, answered_queries: 0 };
    current.items += 1;
    providerMap.set(result.source_id, current);
  }
  const providers = [...providerMap.entries()].map(([id, info]) => ({ id, ...info }));
  let readFailures: Array<{ rank: number; url: string; code: string; message: string }> = [];
  if (readCount > 0 && results.length) {
    const readOutcome = await readPages(results, query, readCount, deadlineAt, signal, lang);
    readFailures = readOutcome.failures;
  }
  return {
    ok: true,
    query,
    queries,
    intent,
    lang: lang || null,
    requested_results: maxResults,
    results,
    providers,
    failures,
    read_failures: readFailures,
  };
}
