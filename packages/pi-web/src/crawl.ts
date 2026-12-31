import { randomBytes, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { normalizeMatchText, renderBody, renderFocus, renderSection, truncateBody, type ExtractedDocument } from "./document.ts";
import { fetchDocument, type FetchOutcome } from "./web.ts";

export const CRAWL_MODES = ["full", "map", "plan", "run", "get", "diff", "sites", "forget"] as const;
export type CrawlMode = (typeof CRAWL_MODES)[number];

export interface CrawlInput {
  url?: string;
  mode?: CrawlMode;
  explain?: boolean;
  focus?: string;
  refresh?: boolean;
  handle?: string;
  job?: string;
  section?: string;
  offset?: number;
  host?: string;
  max_pages?: number;
  map_limit?: number;
  max_depth?: number;
  max_total_chars?: number;
  per_page_max?: number;
  include_paths?: string[];
  exclude_paths?: string[];
  same_host?: boolean;
  respect_robots?: boolean;
  deadline_s?: number;
  since_last?: boolean;
  dataset?: boolean;
  resume?: string;
}

export interface CrawlOutcome {
  meta: Record<string, unknown>;
  body: string;
  isError: boolean;
}

interface CrawlConfig {
  mode: CrawlMode;
  explain: boolean;
  focus: string;
  refresh: boolean;
  maxPages: number;
  mapLimit: number;
  maxDepth: number;
  maxTotalChars: number;
  perPageMax: number;
  includePaths: string[];
  excludePaths: string[];
  sameHost: boolean;
  respectRobots: boolean;
  deadlineS: number;
  sinceLast: boolean;
  dataset: boolean;
}

interface RobotsRule {
  allow: boolean;
  pattern: string;
  regex: RegExp;
}

interface RobotsData {
  rules: RobotsRule[];
  crawlDelayMs: number;
  sitemaps: string[];
}

interface StoredPage {
  handle: string;
  url: string;
  title: string;
  section: string;
  family: string;
  depth: number;
  status: "ok" | "incomplete";
  chars: number;
  truncated: boolean;
  body: string;
  doc: ExtractedDocument | null;
  fingerprint: string;
  order: number;
  changed?: "new" | "changed" | "unchanged";
}

interface CrawlError {
  url: string;
  depth: number;
  code: string;
  status: number;
  message: string;
}

interface FrontierItem {
  url: string;
  depth: number;
  priority: number;
  seq: number;
  linkText: string;
}

interface CrawlJob {
  id: string;
  mode: "full" | "run" | "diff";
  seedUrl: string;
  host: string;
  createdAt: string;
  updatedAt: string;
  complete: boolean;
  reason: string;
  pages: StoredPage[];
  errors: CrawlError[];
  frontier: FrontierItem[];
  enqueued: string[];
  charsUsed: number;
  fetchedCount: number;
  config: {
    focus: string;
    maxPages: number;
    mapLimit: number;
    maxDepth: number;
    maxTotalChars: number;
    perPageMax: number;
    includePaths: string[];
    excludePaths: string[];
    sameHost: boolean;
    respectRobots: boolean;
    sinceLast: boolean;
    dataset: boolean;
  };
  warnings: Array<{ url: string; code: string; message: string }>;
  diff?: {
    new: string[];
    changed: string[];
    removed: string[];
    unseen: string[];
    previous: boolean;
  };
}

interface DossierPage {
  url: string;
  title: string;
  section: string;
  fingerprint: string;
}

interface Dossier {
  host: string;
  seedUrl: string;
  updatedAt: string;
  lastJob: string;
  pages: DossierPage[];
}

interface Candidate {
  url: string;
  depth: number;
  reason: string;
  linkText: string;
}

interface DiscoveryResult {
  seed: Extract<FetchOutcome, { ok: true }>;
  robots: RobotsData;
  robotsStatus: string;
  sitemapUrls: Candidate[];
  warnings: Array<{ url: string; code: string; message: string }>;
  robotsFetchMs: number;
}

const CRAWL_CONCURRENCY = 4;
const MAX_FRONTIER = 5000;
const DOSSIER_TTL_MS = 5 * 60 * 1000;
const MAX_ROBOTS_BYTES = 256 * 1024;
const MAX_SITEMAP_BYTES = 2 * 1024 * 1024;
const MAX_SITEMAP_FETCHES = 5;
const PLAN_RESERVE_LIMIT = 20;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 pi-web/0.1";
const ASSET_URL_RE =
  /\.(?:png|jpe?g|gif|svg|webp|ico|css|js|mjs|map|zip|gz|tgz|tar|rar|7z|mp3|mp4|webm|mov|avi|woff2?|ttf|eot|otf|wasm|exe|dmg|apk|iso)$/i;

function failure(
  code: string,
  kind: "invalid" | "unsupported" | "not_found" | "network" | "http" | "timeout" | "robots",
  message: string,
  extra: Record<string, unknown> = {},
): CrawlOutcome {
  const isError = kind === "invalid" || kind === "unsupported" || kind === "not_found";
  const next =
    kind === "timeout"
      ? "Retry with a larger deadline or fewer pages."
      : kind === "not_found"
        ? "Check the handle, job id, or stored sites."
        : kind === "robots"
          ? "Use respect_robots=false only where site policy allows, or choose another URL."
          : kind === "invalid" || kind === "unsupported"
            ? "Check the tool arguments and retry."
            : "Retry later or choose another URL.";
  const meta: Record<string, unknown> = { ok: false, error: kind, code, message, ...extra };
  return { meta, body: `${message}\n\nNext action: ${next}`, isError };
}

function normalizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function sectionForUrl(url: URL): string {
  const segments = url.pathname.split("/").filter(Boolean);
  if (!segments.length) return "root";
  let first = segments[0];
  try {
    first = decodeURIComponent(first);
  } catch {}
  return first || "root";
}

function familyForUrl(url: URL): string {
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length <= 1) return segments.length ? `/${segments[0]}` : "/";
  return `/${segments.slice(0, -1).join("/")}`;
}

function isAssetUrl(url: URL): boolean {
  return ASSET_URL_RE.test(url.pathname);
}

function compileGlobs(patterns: string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    const body = pattern
      .split("")
      .map((char) => {
        if (char === "*") return ".*";
        if (char === "?") return ".";
        return char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      })
      .join("");
    compiled.push(new RegExp(`^${body}$`));
  }
  return compiled;
}

function pathAllowed(url: URL, include: RegExp[], exclude: RegExp[]): boolean {
  if (include.length && !include.some((pattern) => pattern.test(url.pathname))) return false;
  if (exclude.some((pattern) => pattern.test(url.pathname))) return false;
  return true;
}

function compileRobotsPattern(pattern: string): RegExp {
  let exact = false;
  let value = pattern;
  if (value.endsWith("$")) {
    exact = true;
    value = value.slice(0, -1);
  }
  const body = value
    .split("")
    .map((char) => {
      if (char === "*") return ".*";
      return char.replace(/[.^${}()|[\]\\?+]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${body}${exact ? "$" : ""}`);
}

function parseRobots(text: string, baseUrl: string): RobotsData {
  const groups: Array<{ agents: string[]; rules: RobotsRule[]; crawlDelayMs: number }> = [];
  const globalSitemaps: string[] = [];
  let current: { agents: string[]; rules: RobotsRule[]; crawlDelayMs: number } | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelayMs: 0 };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    if (key === "sitemap" && value) {
      const normalized = normalizeUrl(value) || normalizeUrl(new URL(value, baseUrl).href);
      if (normalized) globalSitemaps.push(normalized);
      continue;
    }
    if (!current) continue;
    lastWasAgent = false;
    if ((key === "disallow" || key === "allow") && value) {
      current.rules.push({
        allow: key === "allow",
        pattern: value,
        regex: compileRobotsPattern(value),
      });
    } else if (key === "crawl-delay") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) current.crawlDelayMs = Math.min(seconds * 1000, 60000);
    }
  }
  const specific = groups.filter((group) => group.agents.some((agent) => agent.includes("pi-web")));
  const selected = specific.length ? specific : groups.filter((group) => group.agents.includes("*"));
  const rules = selected.flatMap((group) => group.rules);
  const crawlDelayMs = selected.reduce((max, group) => Math.max(max, group.crawlDelayMs), 0);
  return { rules, crawlDelayMs, sitemaps: [...new Set(globalSitemaps)] };
}

function robotsAllowed(url: URL, robots: RobotsData): boolean {
  if (!robots.rules.length) return true;
  const target = `${url.pathname}${url.search}`;
  let best: RobotsRule | null = null;
  for (const rule of robots.rules) {
    if (!rule.regex.test(target)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) {
      best = rule;
    }
  }
  return !best || best.allow;
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

type RawFetchOutcome =
  | { ok: true; status: number; text: string; finalUrl: string }
  | { ok: false; status: number; kind: "http" | "network" | "timeout"; message: string };

async function fetchRawText(url: string, deadlineAt: number, maxBytes: number, signal?: AbortSignal): Promise<RawFetchOutcome> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return { ok: false, status: 0, kind: "timeout", message: "deadline exceeded" };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, remaining);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        accept: "text/plain,application/xml,text/xml,*/*;q=0.5",
        "accept-encoding": "gzip, deflate, br",
        "user-agent": USER_AGENT,
      },
    });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {}
      return { ok: false, status: response.status, kind: "http", message: `HTTP ${response.status}` };
    }
    const text = await readLimitedText(response, maxBytes);
    if (text === null) return { ok: false, status: response.status, kind: "http", message: "response exceeded size limit" };
    return { ok: true, status: response.status, text, finalUrl: response.url || url };
  } catch (err) {
    if (timedOut) return { ok: false, status: 0, kind: "timeout", message: "request exceeded its deadline" };
    if (signal?.aborted) return { ok: false, status: 0, kind: "network", message: "cancelled" };
    return { ok: false, status: 0, kind: "network", message: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractSitemapLocs(xml: string): { isIndex: boolean; locs: string[] } {
  const isIndex = /<sitemapindex\b/i.test(xml);
  const locs: string[] = [];
  const regex = /<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml))) {
    const value = decodeXmlEntities(match[1].trim());
    if (value) locs.push(value);
  }
  return { isIndex, locs };
}

async function fetchSitemapUrls(
  seedUrl: string,
  robots: RobotsData,
  discoveryCap: number,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<{ urls: Candidate[]; warnings: Array<{ url: string; code: string; message: string }> }> {
  const warnings: Array<{ url: string; code: string; message: string }> = [];
  const urls: Candidate[] = [];
  const seen = new Set<string>();
  const pending = [...robots.sitemaps];
  let fetched = 0;
  while (pending.length && fetched < MAX_SITEMAP_FETCHES && urls.length < discoveryCap) {
    const sitemapUrl = pending.shift() as string;
    if (/\.gz(?:$|\?)/i.test(sitemapUrl)) continue;
    fetched += 1;
    const outcome = await fetchRawText(sitemapUrl, deadlineAt, MAX_SITEMAP_BYTES, signal);
    if (!outcome.ok) {
      warnings.push({ url: sitemapUrl, code: `sitemap.${outcome.kind}`, message: outcome.message });
      continue;
    }
    const parsed = extractSitemapLocs(outcome.text);
    if (parsed.isIndex) {
      for (const loc of parsed.locs) {
        const normalized = normalizeUrl(new URL(loc, outcome.finalUrl).href);
        if (normalized && !pending.includes(normalized) && pending.length < MAX_SITEMAP_FETCHES) pending.push(normalized);
      }
      continue;
    }
    for (const loc of parsed.locs) {
      if (urls.length >= discoveryCap) break;
      let normalized: string | null = null;
      try {
        normalized = normalizeUrl(new URL(loc, outcome.finalUrl).href);
      } catch {}
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      urls.push({
        url: normalized,
        depth: 1,
        reason: "sitemap",
        linkText: new URL(normalized).pathname,
      });
    }
  }
  return { urls, warnings };
}

function shouldIncludeCandidate(
  rawUrl: string,
  seedUrl: URL,
  depth: number,
  config: CrawlConfig,
  include: RegExp[],
  exclude: RegExp[],
  robots: RobotsData,
  respectRobots: boolean,
): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  if (depth > config.maxDepth) return null;
  if (config.sameHost && url.host.toLowerCase() !== seedUrl.host.toLowerCase()) return null;
  if (isAssetUrl(url)) return null;
  if (!pathAllowed(url, include, exclude)) return null;
  if (respectRobots && !robotsAllowed(url, robots)) return null;
  return url.href;
}

async function discoverSite(
  seedUrl: string,
  seedRequested: URL,
  config: CrawlConfig,
  include: RegExp[],
  exclude: RegExp[],
  deadlineAt: number,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; result: DiscoveryResult } | { ok: false; outcome: CrawlOutcome }> {
  let robots: RobotsData = { rules: [], crawlDelayMs: 0, sitemaps: [] };
  let robotsStatus = "not-requested";
  const warnings: Array<{ url: string; code: string; message: string }> = [];
  if (config.respectRobots) {
    const robotsUrl = new URL("/robots.txt", seedRequested.origin).href;
    const started = Date.now();
    const raw = await fetchRawText(robotsUrl, deadlineAt, MAX_ROBOTS_BYTES, signal);
    if (raw.ok) {
      robots = parseRobots(raw.text, raw.finalUrl);
      robotsStatus = "allowed";
    } else if (raw.kind === "http" && raw.status >= 400 && raw.status < 500) {
      robotsStatus = `unavailable:${raw.status}`;
    } else if (raw.kind === "timeout") {
      return {
        ok: false,
        outcome: failure("robots.timeout", "timeout", `robots.txt request timed out for ${robotsUrl}`),
      };
    } else {
      return {
        ok: false,
        outcome: failure("robots.unreachable", "robots", `robots.txt could not be checked for ${robotsUrl}: ${raw.message}`, {
          url: robotsUrl,
          status: raw.status,
        }),
      };
    }
    if (!robotsAllowed(seedRequested, robots)) {
      return {
        ok: false,
        outcome: failure("robots.disallowed", "robots", `robots.txt disallows the seed path ${seedRequested.pathname}`, {
          url: robotsUrl,
        }),
      };
    }
    if (robotsStatus === "allowed") robotsStatus = `rules:${robots.rules.length}`;
    const sitemapCap = config.mapLimit > 0 ? Math.max(config.mapLimit, config.maxPages * 10) : config.maxPages * 10;
    const discoveryCap = Math.min(50000, Math.max(sitemapCap, 200));
    const sitemapPromise = fetchSitemapUrls(seedUrl, robots, discoveryCap, deadlineAt, signal);
    const seedPromise = fetchDocument(seedUrl, {
      deadlineMs: Math.max(1, deadlineAt - Date.now()),
      signal,
    });
    const [sitemapOutcome, seedOutcome] = await Promise.all([sitemapPromise, seedPromise]);
    if (!seedOutcome.ok) {
      return { ok: false, outcome: fetchFailureOutcome(seedOutcome, seedUrl) };
    }
    warnings.push(...sitemapOutcome.warnings);
    return {
      ok: true,
      result: {
        seed: seedOutcome,
        robots,
        robotsStatus,
        sitemapUrls: sitemapOutcome.urls,
        warnings,
        robotsFetchMs: Date.now() - started,
      },
    };
  }
  const seedOutcome = await fetchDocument(seedUrl, {
    deadlineMs: Math.max(1, deadlineAt - Date.now()),
    signal,
  });
  if (!seedOutcome.ok) return { ok: false, outcome: fetchFailureOutcome(seedOutcome, seedUrl) };
  return {
    ok: true,
    result: { seed: seedOutcome, robots, robotsStatus, sitemapUrls: [], warnings, robotsFetchMs: 0 },
  };
}

function fetchFailureOutcome(outcome: Extract<FetchOutcome, { ok: false }>, url: string): CrawlOutcome {
  const kind =
    outcome.kind === "timeout" ? "timeout" : outcome.kind === "network" ? "network" : outcome.kind === "http" ? "http" : "invalid";
  return failure(outcome.code, kind, outcome.message, {
    url,
    status: outcome.status,
    fetch_error: outcome.fetchError,
    verdict: outcome.verdict,
  });
}

function collectCandidates(
  seedUrl: string,
  seedRequested: URL,
  seedDoc: ExtractedDocument,
  sitemapUrls: Candidate[],
  config: CrawlConfig,
  include: RegExp[],
  exclude: RegExp[],
  robots: RobotsData,
): Candidate[] {
  const candidates: Candidate[] = [];
  const seen = new Set<string>([seedUrl]);
  const add = (rawUrl: string, depth: number, reason: string, linkText: string) => {
    const normalized = shouldIncludeCandidate(rawUrl, seedRequested, depth, config, include, exclude, robots, config.respectRobots);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push({ url: normalized, depth, reason, linkText });
  };
  for (const link of seedDoc.links) add(link.href, 1, "link", link.text);
  for (const sitemap of sitemapUrls) add(sitemap.url, 1, sitemap.reason, sitemap.linkText);
  return candidates;
}

function focusScore(url: string, text: string, focus: string): number {
  if (!focus) return 0;
  const terms = [
    ...new Set(
      normalizeMatchText(focus)
        .split(/\s+/)
        .filter((word) => word.length >= 3),
    ),
  ];
  if (!terms.length) return 0;
  const haystack = normalizeMatchText(`${url} ${text}`);
  return terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
}

function crawlConfig(input: CrawlInput, defaults?: CrawlConfig): CrawlConfig {
  const mode = (input.mode ?? defaults?.mode ?? "full") as CrawlMode;
  const number = (value: unknown, fallback: number, min: number, max: number): number =>
    Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(Number(value)))) : fallback;
  return {
    mode,
    explain: input.explain ?? defaults?.explain ?? false,
    focus: (input.focus ?? defaults?.focus ?? "").trim(),
    refresh: input.refresh ?? defaults?.refresh ?? false,
    maxPages: number(input.max_pages, defaults?.maxPages ?? 10, 1, 200),
    mapLimit: number(input.map_limit, defaults?.mapLimit ?? 120, 1, 50000),
    maxDepth: number(input.max_depth, defaults?.maxDepth ?? 2, 0, 20),
    maxTotalChars: number(input.max_total_chars, defaults?.maxTotalChars ?? 60000, 1, 500000),
    perPageMax: number(input.per_page_max, defaults?.perPageMax ?? 8000, 1, 40000),
    includePaths: input.include_paths ?? defaults?.includePaths ?? [],
    excludePaths: input.exclude_paths ?? defaults?.excludePaths ?? [],
    sameHost: input.same_host ?? defaults?.sameHost ?? true,
    respectRobots: input.respect_robots ?? defaults?.respectRobots ?? true,
    deadlineS: number(input.deadline_s, defaults?.deadlineS ?? 120, 1, 600),
    sinceLast: input.since_last ?? defaults?.sinceLast ?? false,
    dataset: input.dataset ?? defaults?.dataset ?? false,
  };
}

function stateDirs(stateDir: string): { jobs: string; dossiers: string } {
  return {
    jobs: path.join(stateDir, "jobs"),
    dossiers: path.join(stateDir, "dossiers"),
  };
}

function safeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(temp, file);
}

async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    const text = await fs.readFile(file, "utf8");
    return JSON.parse(text) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function jobFile(stateDir: string, id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("invalid job id");
  return path.join(stateDirs(stateDir).jobs, `${id}.json`);
}

function dossierFile(stateDir: string, host: string): string {
  return path.join(stateDirs(stateDir).dossiers, `${safeKey(host)}.json`);
}

async function readDossier(stateDir: string, host: string): Promise<Dossier | null> {
  return readJsonFile<Dossier>(dossierFile(stateDir, host));
}

async function writeDossier(stateDir: string, dossier: Dossier): Promise<void> {
  await writeJsonAtomic(dossierFile(stateDir, dossier.host), dossier);
}

async function listDossiers(stateDir: string): Promise<Dossier[]> {
  const dir = stateDirs(stateDir).dossiers;
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const dossiers: Dossier[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const dossier = await readJsonFile<Dossier>(path.join(dir, entry));
    if (dossier) dossiers.push(dossier);
  }
  dossiers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return dossiers;
}

async function deleteDossier(stateDir: string, host: string): Promise<boolean> {
  try {
    await fs.unlink(dossierFile(stateDir, host));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function readJob(stateDir: string, id: string): Promise<CrawlJob | null> {
  return readJsonFile<CrawlJob>(jobFile(stateDir, id));
}

async function newestJob(stateDir: string): Promise<CrawlJob | null> {
  const dir = stateDirs(stateDir).jobs;
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let newest: CrawlJob | null = null;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const job = await readJsonFile<CrawlJob>(path.join(dir, entry));
    if (!job) continue;
    if (!newest || job.updatedAt > newest.updatedAt) newest = job;
  }
  return newest;
}

function fingerprintDoc(doc: ExtractedDocument): string {
  const content = doc.blocks.map((block) => `${block.kind}:${block.plain}`).join("\n");
  return createHash("sha256").update(content).digest("hex");
}

function pageBodyFor(doc: ExtractedDocument, config: CrawlConfig): string {
  if (config.focus) return renderFocus(doc, config.focus, 8);
  return renderBody(doc);
}

function storePage(
  outcome: Extract<FetchOutcome, { ok: true }>,
  item: FrontierItem,
  handle: string,
  order: number,
  config: CrawlConfig,
  remainingChars: number,
): StoredPage {
  const doc = outcome.doc;
  const url = new URL(item.url);
  const title = doc.title || url.pathname || item.url;
  const rawBody = outcome.thin ? "" : pageBodyFor(doc, config);
  const limit = Math.max(1, Math.min(config.perPageMax, Math.max(1, remainingChars)));
  const truncated = outcome.thin ? { text: "", nextOffset: null, complete: true } : truncateBody(rawBody, limit, 0);
  return {
    handle,
    url: item.url,
    title,
    section: sectionForUrl(url),
    family: familyForUrl(url),
    depth: item.depth,
    status: outcome.thin ? "incomplete" : "ok",
    chars: truncated.text.length,
    truncated: !truncated.complete,
    body: truncated.text,
    doc,
    fingerprint: fingerprintDoc(doc),
    order,
  };
}

function pageFromSeed(outcome: Extract<FetchOutcome, { ok: true }>, seedUrl: string, config: CrawlConfig): StoredPage {
  return storePage(outcome, { url: seedUrl, depth: 0, priority: 0, seq: 0, linkText: "" }, "p1", 0, config, config.maxTotalChars);
}

function mergeCandidatesForQueue(
  existing: FrontierItem[],
  candidates: Candidate[],
  seedRequested: URL,
  config: CrawlConfig,
  include: RegExp[],
  exclude: RegExp[],
  robots: RobotsData,
  enqueued: Set<string>,
): number {
  let skipped = 0;
  let seq = existing.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
  for (const candidate of candidates) {
    const normalized = shouldIncludeCandidate(
      candidate.url,
      seedRequested,
      candidate.depth,
      config,
      include,
      exclude,
      robots,
      config.respectRobots,
    );
    if (!normalized || enqueued.has(normalized)) continue;
    if (existing.length >= MAX_FRONTIER) {
      skipped += 1;
      continue;
    }
    enqueued.add(normalized);
    existing.push({
      url: normalized,
      depth: candidate.depth,
      priority: focusScore(normalized, candidate.linkText, config.focus),
      seq: seq++,
      linkText: candidate.linkText,
    });
  }
  return skipped;
}

function takeNextItem(frontier: FrontierItem[]): FrontierItem | null {
  if (!frontier.length) return null;
  let bestIndex = 0;
  for (let i = 1; i < frontier.length; i++) {
    const candidate = frontier[i];
    const best = frontier[bestIndex];
    if (candidate.priority > best.priority || (candidate.priority === best.priority && candidate.seq < best.seq)) {
      bestIndex = i;
    }
  }
  return frontier.splice(bestIndex, 1)[0] || null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ExecuteResult {
  job: CrawlJob;
  stoppedReason: string;
}

async function executeJob(
  job: CrawlJob,
  config: CrawlConfig,
  include: RegExp[],
  exclude: RegExp[],
  robots: RobotsData,
  stateDir: string,
  state: { deadlineAt: number; signal?: AbortSignal },
): Promise<ExecuteResult> {
  const seedRequested = new URL(job.seedUrl);
  const enqueued = new Set(job.enqueued);
  let frontier = job.frontier;
  let stopReason = job.reason;
  let frontierSkipped = 0;
  let running = 0;
  let deadlineHit = false;
  let sawTimeout = false;
  const pages = job.pages;
  const errors = job.errors;
  let resolveIdle: (() => void) | null = null;
  let nextFetchAt = 0;

  const canStart = (): boolean => {
    if (deadlineHit || Date.now() >= state.deadlineAt || state.signal?.aborted) {
      deadlineHit = true;
      return false;
    }
    if (pages.length + errors.length + running >= config.maxPages) return false;
    if (job.charsUsed >= config.maxTotalChars) return false;
    return frontier.length > 0;
  };

  const pump = () => {
    while (running < (robots.crawlDelayMs > 0 ? 1 : CRAWL_CONCURRENCY) && canStart()) {
      const item = takeNextItem(frontier);
      if (!item) break;
      const waitUntil = robots.crawlDelayMs > 0 ? Math.max(nextFetchAt, Date.now()) : 0;
      running += 1;
      const task = (async () => {
        try {
          if (waitUntil > Date.now()) {
            const waitMs = waitUntil - Date.now();
            if (waitUntil >= state.deadlineAt) {
              deadlineHit = true;
              frontier.unshift(item);
              return;
            }
            await delay(waitMs);
          }
          if (Date.now() >= state.deadlineAt || state.signal?.aborted) {
            frontier.unshift(item);
            deadlineHit = true;
            return;
          }
          const started = Date.now();
          if (robots.crawlDelayMs > 0) {
            nextFetchAt = started + robots.crawlDelayMs;
          }
          job.fetchedCount += 1;
          const outcome = await fetchDocument(item.url, {
            deadlineMs: Math.max(1, state.deadlineAt - Date.now()),
            signal: state.signal,
          });
          if (!outcome.ok) {
            if (outcome.kind === "timeout") sawTimeout = true;
            errors.push({
              url: item.url,
              depth: item.depth,
              code: outcome.code,
              status: outcome.status,
              message: outcome.message,
            });
            if (outcome.kind === "timeout") deadlineHit = Date.now() >= state.deadlineAt;
            return;
          }
          const order = pages.length + errors.length;
          const handle = `p${pages.length + 1}`;
          const remaining = config.maxTotalChars - job.charsUsed;
          const page = storePage(outcome, item, handle, order, config, remaining);
          pages.push(page);
          job.charsUsed += page.chars;
          if (page.status === "ok") {
            const linkCandidates: Candidate[] = [];
            for (const link of outcome.doc.links) {
              linkCandidates.push({ url: link.href, depth: item.depth + 1, reason: "link", linkText: link.text });
            }
            frontierSkipped += mergeCandidatesForQueue(frontier, linkCandidates, seedRequested, config, include, exclude, robots, enqueued);
          }
        } finally {
          running -= 1;
          if (resolveIdle && running === 0 && (frontier.length === 0 || !canStart())) {
            const resolve = resolveIdle;
            resolveIdle = null;
            resolve();
          }
          pump();
        }
      })();
      void task.catch((err: unknown) => {
        errors.push({
          url: item.url,
          depth: item.depth,
          code: "crawl.internal",
          status: 0,
          message: err instanceof Error ? err.message : String(err),
        });
      });
      if (robots.crawlDelayMs <= 0) continue;
    }
    if (running === 0 && (frontier.length === 0 || !canStart())) {
      if (resolveIdle) {
        const resolve = resolveIdle;
        resolveIdle = null;
        resolve();
      }
    }
  };

  for (let round = 0; round < 1; round++) {
    pump();
  }
  while (running > 0 || (frontier.length > 0 && canStart())) {
    if (running > 0) {
      await new Promise<void>((resolve) => {
        resolveIdle = resolve;
        if (running === 0) {
          resolveIdle = null;
          resolve();
        }
      });
    } else {
      pump();
    }
  }
  if (sawTimeout) {
    stopReason = "deadline";
  } else if (pages.length + errors.length >= config.maxPages && frontier.length > 0) {
    stopReason = "max_pages";
  } else if (job.charsUsed >= config.maxTotalChars && frontier.length > 0) {
    stopReason = "max_total_chars";
  } else if (deadlineHit && frontier.length > 0) {
    stopReason = "deadline";
  } else {
    stopReason = "frontier_exhausted";
  }
  const complete = stopReason === "frontier_exhausted";
  job.complete = complete;
  job.reason = stopReason;
  job.updatedAt = new Date().toISOString();
  job.frontier = frontier;
  job.enqueued = [...enqueued];
  job.config = {
    focus: config.focus,
    maxPages: config.maxPages,
    mapLimit: config.mapLimit,
    maxDepth: config.maxDepth,
    maxTotalChars: config.maxTotalChars,
    perPageMax: config.perPageMax,
    includePaths: config.includePaths,
    excludePaths: config.excludePaths,
    sameHost: config.sameHost,
    respectRobots: config.respectRobots,
    sinceLast: config.sinceLast,
    dataset: config.dataset,
  };
  job.warnings = [...job.warnings];
  if (frontierSkipped > 0) {
    job.warnings.push({
      url: job.seedUrl,
      code: "frontier.limit",
      message: `${frontierSkipped} discovered URLs were not queued because the frontier cap was reached`,
    });
  }
  await writeJsonAtomic(jobFile(stateDir, job.id), job);
  return { job, stoppedReason: stopReason };
}

function markChanges(pages: StoredPage[], previous: Dossier | null): CrawlJob["diff"] {
  if (!previous) {
    for (const page of pages) page.changed = "new";
    return { new: pages.map((page) => page.url), changed: [], removed: [], unseen: [], previous: false };
  }
  const prior = new Map(previous.pages.map((page) => [page.url, page.fingerprint]));
  const newUrls: string[] = [];
  const changedUrls: string[] = [];
  const currentUrls = new Set<string>();
  for (const page of pages) {
    currentUrls.add(page.url);
    const old = prior.get(page.url);
    if (old === undefined) {
      page.changed = "new";
      newUrls.push(page.url);
    } else if (old !== page.fingerprint) {
      page.changed = "changed";
      changedUrls.push(page.url);
    } else {
      page.changed = "unchanged";
    }
  }
  const unseen = previous.pages.map((page) => page.url).filter((url) => !currentUrls.has(url));
  return { new: newUrls, changed: changedUrls, removed: unseen, unseen, previous: true };
}

function buildSiteModel(candidates: Candidate[], seedUrl: string, previous: Dossier | null): Record<string, unknown> {
  const urls = [seedUrl, ...candidates.map((candidate) => candidate.url)];
  const sections = new Map<string, string[]>();
  const families = new Map<string, string[]>();
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const section = sectionForUrl(url);
    const family = familyForUrl(url);
    const sectionList = sections.get(section) || [];
    sectionList.push(raw);
    sections.set(section, sectionList);
    const familyList = families.get(family) || [];
    familyList.push(raw);
    families.set(family, familyList);
  }
  return {
    urls,
    total: urls.length,
    sections: [...sections.entries()]
      .map(([name, list]) => ({ name, count: list.length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    families: [...families.entries()]
      .map(([name, list]) => ({ name, count: list.length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    freshness: {
      updated_at: previous?.updatedAt || null,
      previous_pages: previous?.pages.length || 0,
    },
  };
}

function renderMapBody(host: string, model: Record<string, unknown>, urls: string[], listed: number, total: number): string {
  const sections = model.sections as Array<{ name: string; count: number }>;
  const lines = [`# Site map: ${host}`, ""];
  for (const section of sections) {
    lines.push(`## ${section.name} (${section.count})`);
    const matches = urls.filter((raw) => {
      try {
        return sectionForUrl(new URL(raw)) === section.name;
      } catch {
        return false;
      }
    });
    for (const raw of matches) lines.push(`- ${raw}`);
    lines.push("");
  }
  if (listed < total) {
    lines.push(`*[map limited: ${listed} of ${total} URLs shown]*`);
  }
  return lines.join("\n").trim();
}

function buildPlan(
  seedUrl: string,
  candidates: Candidate[],
  config: CrawlConfig,
): {
  selected: Array<{ url: string; reason: string; section: string; cost_chars: number; depth: number }>;
  reserve: Array<{ url: string; reason: string; section: string; cost_chars: number; depth: number }>;
  table: Array<{ status: string; url: string; reason: string; section: string; priority: number }>;
  omitted: number;
} {
  const all: Candidate[] = [{ url: seedUrl, depth: 0, reason: "seed", linkText: "" }, ...candidates];
  const unique: Candidate[] = [];
  const seen = new Set<string>();
  for (const candidate of all) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    unique.push(candidate);
  }
  const ranked = unique
    .map((candidate, index) => ({
      candidate,
      index,
      priority: candidate.url === seedUrl ? 1000000 : focusScore(candidate.url, candidate.linkText, config.focus),
    }))
    .sort((a, b) => b.priority - a.priority || a.index - b.index)
    .map((item) => item.candidate);
  const selected = ranked.slice(0, config.maxPages);
  const reserve = ranked.slice(config.maxPages, config.maxPages + PLAN_RESERVE_LIMIT);
  const tableLimit = Math.min(ranked.length, Math.max(config.maxPages * 2, 40));
  const table = ranked.slice(0, tableLimit).map((candidate, index) => ({
    status: index < config.maxPages ? "selected" : index < config.maxPages + PLAN_RESERVE_LIMIT ? "reserved" : "left_to_budget",
    url: candidate.url,
    reason: candidate.reason,
    section: (() => {
      try {
        return sectionForUrl(new URL(candidate.url));
      } catch {
        return "root";
      }
    })(),
    priority: focusScore(candidate.url, candidate.linkText, config.focus),
  }));
  const describe = (candidate: Candidate) => ({
    url: candidate.url,
    reason: candidate.reason === "seed" ? "seed URL" : candidate.reason === "sitemap" ? "listed in sitemap" : "linked from seed",
    section: (() => {
      try {
        return sectionForUrl(new URL(candidate.url));
      } catch {
        return "root";
      }
    })(),
    cost_chars: config.perPageMax,
    depth: candidate.depth,
  });
  return {
    selected: selected.map(describe),
    reserve: reserve.map(describe),
    table,
    omitted: ranked.length - table.length,
  };
}

function renderPlanBody(host: string, plan: ReturnType<typeof buildPlan>, explain: boolean): string {
  const lines = [`# Crawl plan: ${host}`, "", "## Selected", ""];
  plan.selected.forEach((entry, index) => {
    lines.push(`${index + 1}. ${entry.url} — ${entry.reason}; section ${entry.section}; ~${entry.cost_chars} chars`);
  });
  if (plan.reserve.length) {
    lines.push("", "## Reserve", "");
    plan.reserve.forEach((entry, index) => {
      lines.push(`${index + 1}. ${entry.url} — ${entry.reason}; section ${entry.section}; ~${entry.cost_chars} chars`);
    });
  }
  if (explain) {
    lines.push("", "## Candidate table", "", "| status | url | reason | section | priority |", "| --- | --- | --- | --- | --- |");
    for (const row of plan.table) {
      lines.push(`| ${row.status} | ${row.url} | ${row.reason} | ${row.section} | ${row.priority} |`);
    }
    if (plan.omitted > 0) lines.push("", `*[${plan.omitted} candidates omitted from the table]*`);
  }
  return lines.join("\n").trim();
}

function pageCard(page: StoredPage): Record<string, unknown> {
  const card: Record<string, unknown> = {
    handle: page.handle,
    url: page.url,
    title: page.title,
    section: page.section,
    family: page.family,
    depth: page.depth,
    status: page.status,
    chars: page.chars,
    truncated: page.truncated,
  };
  if (page.changed) card.changed = page.changed;
  return card;
}

function renderDigestBody(
  host: string,
  pages: StoredPage[],
  errors: CrawlError[],
  mode: string,
  diff: CrawlJob["diff"] | undefined,
): string {
  const lines = [`# Crawl digest: ${host}`];
  if (!pages.length) lines.push("", "No new or changed pages.");
  for (const page of pages) {
    lines.push("", `## ${page.handle} · ${page.title}`, "", page.url, "");
    lines.push(
      `section: ${page.section} · family: ${page.family} · depth: ${page.depth} · ${page.chars} chars${page.truncated ? " · truncated" : ""}${page.changed ? ` · ${page.changed}` : ""}`,
    );
    if (page.status === "incomplete") {
      lines.push("", "*[incomplete: response contained no readable content]*");
    } else if (page.body) {
      lines.push("", page.body);
    }
  }
  if (errors.length) {
    lines.push("", "## Failed pages", "");
    for (const error of errors) {
      lines.push(`- ${error.url} — HTTP ${error.status || 0} ${error.code}: ${error.message}`);
    }
  }
  if (mode === "diff" && diff) {
    const removed = diff.removed.length ? diff.removed : diff.unseen;
    if (removed.length) {
      lines.push("", "## Removed URLs", "");
      for (const url of removed) lines.push(`- ${url}`);
    }
    const unseen = diff.unseen.filter((url) => !diff.removed.includes(url));
    if (unseen.length) {
      lines.push("", "## Unseen prior URLs", "");
      for (const url of unseen) lines.push(`- ${url}`);
    }
  }
  return lines.join("\n").trim();
}

function renderDatasetBody(pages: StoredPage[]): string {
  return pages
    .map((page) =>
      JSON.stringify({
        handle: page.handle,
        url: page.url,
        title: page.title,
        section: page.section,
        family: page.family,
        depth: page.depth,
        status: page.status,
        chars: page.chars,
        truncated: page.truncated,
        changed: page.changed ?? null,
        content: page.body,
      }),
    )
    .join("\n");
}

function buildDigestOutcome(
  job: CrawlJob,
  config: CrawlConfig,
  options: {
    displayMode: string;
    resumed: boolean;
    previous: Dossier | null;
    savedPages?: StoredPage[];
    extraWarnings?: Array<{ url: string; code: string; message: string }>;
  },
): CrawlOutcome {
  const allPages = options.savedPages || job.pages.slice().sort((a, b) => a.order - b.order || a.handle.localeCompare(b.handle));
  let visible = allPages;
  if (config.sinceLast || options.displayMode === "diff") {
    visible = allPages.filter((page) => page.changed === "new" || page.changed === "changed");
  }
  const diff = job.diff;
  const warnings = [...job.warnings, ...(options.extraWarnings || [])];
  const meta: Record<string, unknown> = {
    ok: true,
    mode: options.displayMode,
    url: job.seedUrl,
    host: job.host,
    job: job.id,
    resumed: options.resumed,
    completion: {
      complete: job.complete,
      reason: job.reason,
      pages_fetched: job.fetchedCount,
      pages_returned: visible.length,
      pages_total: allPages.length,
      max_pages: config.maxPages,
      chars_used: job.charsUsed,
      max_total_chars: config.maxTotalChars,
    },
    pages: visible.map(pageCard),
    errors: job.errors,
  };
  if (diff) meta.diff = diff;
  if (warnings.length) meta.warnings = warnings;
  if (config.dataset) {
    meta.dataset = true;
    return { meta, body: renderDatasetBody(visible), isError: false };
  }
  return {
    meta,
    body: renderDigestBody(job.host, visible, job.errors, options.displayMode, diff),
    isError: false,
  };
}

function randomJobId(): string {
  return `c-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

async function handleSites(stateDir: string): Promise<CrawlOutcome> {
  const dossiers = await listDossiers(stateDir);
  const sites = dossiers.map((dossier) => ({
    host: dossier.host,
    url: dossier.seedUrl,
    pages: dossier.pages.length,
    updated_at: dossier.updatedAt,
    job: dossier.lastJob,
    freshness: Date.now() - Date.parse(dossier.updatedAt) < DOSSIER_TTL_MS ? "fresh" : "stale",
  }));
  const lines = ["# Stored sites", ""];
  if (!sites.length) lines.push("No stored dossiers.");
  for (const site of sites) {
    lines.push(`- ${site.host} — ${site.pages} pages; updated ${site.updated_at}; ${site.freshness}; job ${site.job}`);
  }
  return {
    meta: { ok: true, mode: "sites", sites },
    body: lines.join("\n").trim(),
    isError: false,
  };
}

async function handleForget(stateDir: string, input: CrawlInput): Promise<CrawlOutcome> {
  const raw = (input.host || input.url || "").trim();
  if (!raw) return failure("crawl.invalid", "invalid", "mode=forget requires host or url");
  let host = raw;
  try {
    if (raw.includes("://")) host = new URL(raw).host;
    else if (raw.includes("/") || raw.includes(":")) host = new URL(`http://${raw}`).host;
  } catch {
    return failure("crawl.invalid", "invalid", `invalid host or URL: ${raw}`);
  }
  const removed = await deleteDossier(stateDir, host);
  return {
    meta: { ok: true, mode: "forget", host: host.toLowerCase(), removed },
    body: removed ? `Removed dossier for ${host.toLowerCase()}.` : `No stored dossier for ${host.toLowerCase()}.`,
    isError: false,
  };
}

function parseHandle(handle: string | undefined, jobArg: string | undefined): { jobId: string | null; handle: string } | null {
  if (!handle) return null;
  const parts = handle.split(":");
  if (parts.length === 1) {
    if (!/^p\d+$/.test(parts[0])) return null;
    return { jobId: jobArg || null, handle: parts[0] };
  }
  if (parts.length === 2 && /^p\d+$/.test(parts[1]) && /^[A-Za-z0-9_-]+$/.test(parts[0])) {
    return { jobId: parts[0], handle: parts[1] };
  }
  return null;
}

async function handleGet(stateDir: string, input: CrawlInput, config: CrawlConfig): Promise<CrawlOutcome> {
  const parsed = parseHandle(input.handle, input.job);
  if (!parsed) return failure("crawl.invalid", "invalid", "mode=get requires handle pN or job:pN");
  let job: CrawlJob | null = null;
  if (parsed.jobId) {
    job = await readJob(stateDir, parsed.jobId);
  } else if (input.job) {
    job = await readJob(stateDir, input.job);
  } else {
    job = await newestJob(stateDir);
  }
  if (!job) {
    return failure("crawl.notfound", "not_found", `no stored job found for handle ${input.handle}`, {
      job: parsed.jobId || input.job || null,
    });
  }
  const page = job.pages.find((item) => item.handle === parsed.handle);
  if (!page) {
    return failure("crawl.notfound", "not_found", `page handle ${parsed.handle} was not found in job ${job.id}`, {
      job: job.id,
      handle: parsed.handle,
    });
  }
  const doc = page.doc;
  let body = page.body;
  if (doc) {
    if (input.section) body = renderSection(doc, input.section).body;
    else if (input.focus) body = renderFocus(doc, input.focus, 8);
    else body = renderBody(doc);
  }
  const offset = Number.isFinite(input.offset) ? Math.max(0, Math.floor(Number(input.offset))) : 0;
  const limit = job.config.perPageMax || config.perPageMax;
  const truncated = truncateBody(body, limit, offset);
  const meta: Record<string, unknown> = {
    ok: true,
    mode: "get",
    job: job.id,
    handle: page.handle,
    url: page.url,
    title: page.title,
    section: input.section || page.section,
    status: page.status,
    content_complete: truncated.complete,
  };
  if (truncated.nextOffset !== null) {
    meta.next_offset = truncated.nextOffset;
    meta.next_action = `continue with offset=${truncated.nextOffset}`;
  }
  return { meta, body: truncated.text, isError: false };
}

async function handleMapOrPlan(
  seedUrl: string,
  config: CrawlConfig,
  options: { stateDir: string; signal?: AbortSignal },
): Promise<CrawlOutcome> {
  const seedRequested = new URL(seedUrl);
  const include = compileGlobs(config.includePaths);
  const exclude = compileGlobs(config.excludePaths);
  const deadlineAt = Date.now() + config.deadlineS * 1000;
  const discovered = await discoverSite(seedUrl, seedRequested, config, include, exclude, deadlineAt, options.signal);
  if (!discovered.ok) return discovered.outcome;
  const result = discovered.result;
  const candidates = collectCandidates(
    seedUrl,
    seedRequested,
    result.seed.doc,
    result.sitemapUrls,
    config,
    include,
    exclude,
    result.robots,
  );
  const previous = await readDossier(options.stateDir, seedRequested.host.toLowerCase());
  const stats = {
    candidates: candidates.length,
    robots: result.robotsStatus,
  };
  if (config.mode === "map") {
    const model = buildSiteModel(candidates, seedUrl, previous);
    const allUrls = model.urls as string[];
    const listed = allUrls.slice(0, config.mapLimit);
    return {
      meta: {
        ok: true,
        mode: "map",
        url: seedUrl,
        host: seedRequested.host.toLowerCase(),
        site: {
          total: model.total,
          listed: listed.length,
          truncated: listed.length < allUrls.length,
          sections: model.sections,
          families: model.families,
          freshness: model.freshness,
        },
        completion: { complete: true, reason: "discovery" },
        stats,
        ...(result.warnings.length ? { warnings: result.warnings } : {}),
      },
      body: renderMapBody(seedRequested.host.toLowerCase(), model, listed, listed.length, allUrls.length),
      isError: false,
    };
  }
  const plan = buildPlan(seedUrl, candidates, config);
  return {
    meta: {
      ok: true,
      mode: "plan",
      url: seedUrl,
      host: seedRequested.host.toLowerCase(),
      plan: { selected: plan.selected, reserve: plan.reserve },
      completion: { complete: true, reason: "planned" },
      stats,
      ...(config.explain ? { explain: { table: plan.table, omitted: plan.omitted } } : {}),
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
    },
    body: renderPlanBody(seedRequested.host.toLowerCase(), plan, config.explain),
    isError: false,
  };
}

async function handleCrawl(
  input: CrawlInput,
  config: CrawlConfig,
  options: { stateDir: string; signal?: AbortSignal },
): Promise<CrawlOutcome> {
  if (!input.url || !input.url.trim()) return failure("crawl.invalid", "invalid", "url is required for crawl modes");
  const seedUrl = normalizeUrl(input.url);
  if (!seedUrl) return failure("crawl.invalid", "invalid", `invalid or unsupported URL: ${input.url}`);
  const seedRequested = new URL(seedUrl);
  const host = seedRequested.host.toLowerCase();
  const include = compileGlobs(config.includePaths);
  const exclude = compileGlobs(config.excludePaths);
  const previous = await readDossier(options.stateDir, host);
  if (config.mode === "diff" && previous && !config.refresh) {
    const age = Date.now() - Date.parse(previous.updatedAt);
    if (Number.isFinite(age) && age >= 0 && age < DOSSIER_TTL_MS) {
      const diff = { new: [], changed: [], removed: [], unseen: [], previous: true };
      return {
        meta: {
          ok: true,
          mode: "diff",
          url: previous.seedUrl,
          host,
          cached: true,
          job: previous.lastJob,
          diff,
          completion: { complete: true, reason: "warm_dossier" },
          freshness: { age_ms: age, ttl_ms: DOSSIER_TTL_MS },
        },
        body: `# Diff: ${host}\n\nWarm dossier is fresh (${Math.round(age / 1000)}s old). Pass refresh=true to revalidate.`,
        isError: false,
      };
    }
  }
  const deadlineAt = Date.now() + config.deadlineS * 1000;
  const discovered = await discoverSite(seedUrl, seedRequested, config, include, exclude, deadlineAt, options.signal);
  if (!discovered.ok) return discovered.outcome;
  const discovery = discovered.result;
  const seedPage = pageFromSeed(discovery.seed, seedUrl, config);
  const jobMode: CrawlJob["mode"] = config.mode === "diff" ? "diff" : config.mode === "run" ? "run" : "full";
  const jobId = randomJobId();
  const now = new Date().toISOString();
  const candidates = collectCandidates(
    seedUrl,
    seedRequested,
    discovery.seed.doc,
    discovery.sitemapUrls,
    config,
    include,
    exclude,
    discovery.robots,
  );
  const enqueued = new Set<string>([seedUrl]);
  const frontier: FrontierItem[] = [];
  let seq = 1;
  for (const candidate of candidates) {
    if (enqueued.has(candidate.url)) continue;
    if (frontier.length >= MAX_FRONTIER) continue;
    enqueued.add(candidate.url);
    frontier.push({
      url: candidate.url,
      depth: candidate.depth,
      priority: focusScore(candidate.url, candidate.linkText, config.focus),
      seq: seq++,
      linkText: candidate.linkText,
    });
  }
  const job: CrawlJob = {
    id: jobId,
    mode: jobMode,
    seedUrl,
    host,
    createdAt: now,
    updatedAt: now,
    complete: false,
    reason: "frontier_exhausted",
    pages: [seedPage],
    errors: [],
    frontier,
    enqueued: [...enqueued],
    charsUsed: seedPage.chars,
    fetchedCount: 1,
    config: {
      focus: config.focus,
      maxPages: config.maxPages,
      mapLimit: config.mapLimit,
      maxDepth: config.maxDepth,
      maxTotalChars: config.maxTotalChars,
      perPageMax: config.perPageMax,
      includePaths: config.includePaths,
      excludePaths: config.excludePaths,
      sameHost: config.sameHost,
      respectRobots: config.respectRobots,
      sinceLast: config.sinceLast,
      dataset: config.dataset,
    },
    warnings: discovery.warnings,
  };
  if (config.maxPages <= 1 || config.maxTotalChars <= seedPage.chars) {
    job.complete = frontier.length === 0;
    job.reason = frontier.length === 0 ? "frontier_exhausted" : config.maxPages <= 1 ? "max_pages" : "max_total_chars";
    job.updatedAt = new Date().toISOString();
    await writeJsonAtomic(jobFile(options.stateDir, job.id), job);
  } else {
    await executeJob(job, config, include, exclude, discovery.robots, options.stateDir, {
      deadlineAt,
      signal: options.signal,
    });
  }
  markChanges(job.pages, previous);
  const complete = job.complete;
  const currentUrls = new Set(job.pages.map((page) => page.url));
  const removed = previous ? previous.pages.map((page) => page.url).filter((url) => !currentUrls.has(url) && complete) : [];
  const unseen = previous ? previous.pages.map((page) => page.url).filter((url) => !currentUrls.has(url) && !removed.includes(url)) : [];
  const diff =
    previous || config.mode === "diff"
      ? {
          new: job.pages.filter((page) => page.changed === "new").map((page) => page.url),
          changed: job.pages.filter((page) => page.changed === "changed").map((page) => page.url),
          removed,
          unseen,
          previous: !!previous,
        }
      : undefined;
  if (diff) job.diff = diff;
  await writeJsonAtomic(jobFile(options.stateDir, job.id), job);
  const dossierPages: DossierPage[] = job.pages
    .filter((page) => page.status === "ok")
    .map((page) => ({
      url: page.url,
      title: page.title,
      section: page.section,
      fingerprint: page.fingerprint,
    }));
  if (previous && !complete) {
    const current = new Set(dossierPages.map((page) => page.url));
    for (const old of previous.pages) {
      if (!current.has(old.url)) dossierPages.push(old);
    }
  }
  await writeDossier(options.stateDir, {
    host,
    seedUrl,
    updatedAt: new Date().toISOString(),
    lastJob: job.id,
    pages: dossierPages,
  });
  return buildDigestOutcome(job, config, {
    displayMode: config.mode,
    resumed: false,
    previous,
    extraWarnings: discovery.warnings,
  });
}

async function handleResume(input: CrawlInput, options: { stateDir: string; signal?: AbortSignal }): Promise<CrawlOutcome> {
  const resumeId = (input.resume || "").trim();
  if (!resumeId) return failure("crawl.invalid", "invalid", "resume requires a job id");
  if (!/^[A-Za-z0-9_-]+$/.test(resumeId)) return failure("crawl.invalid", "invalid", `invalid job id: ${resumeId}`);
  const job = await readJob(options.stateDir, resumeId);
  if (!job) return failure("crawl.not_found", "not_found", `no stored job found: ${resumeId}`, { job: resumeId });
  const storedConfig: CrawlConfig = {
    mode: job.mode,
    explain: false,
    focus: job.config.focus,
    refresh: false,
    maxPages: job.config.maxPages,
    mapLimit: job.config.mapLimit,
    maxDepth: job.config.maxDepth,
    maxTotalChars: job.config.maxTotalChars,
    perPageMax: job.config.perPageMax,
    includePaths: job.config.includePaths,
    excludePaths: job.config.excludePaths,
    sameHost: job.config.sameHost,
    respectRobots: job.config.respectRobots,
    deadlineS: 120,
    sinceLast: job.config.sinceLast,
    dataset: job.config.dataset,
  };
  const config = crawlConfig(input, storedConfig);
  if (job.complete) {
    return buildDigestOutcome(job, config, {
      displayMode: job.mode,
      resumed: true,
      previous: await readDossier(options.stateDir, job.host),
    });
  }
  const seedRequested = new URL(job.seedUrl);
  const include = compileGlobs(config.includePaths);
  const exclude = compileGlobs(config.excludePaths);
  const deadlineAt = Date.now() + config.deadlineS * 1000;
  let robots: RobotsData = { rules: [], crawlDelayMs: 0, sitemaps: [] };
  if (config.respectRobots) {
    const robotsUrl = new URL("/robots.txt", seedRequested.origin).href;
    const raw = await fetchRawText(robotsUrl, deadlineAt, MAX_ROBOTS_BYTES, options.signal);
    if (raw.ok) robots = parseRobots(raw.text, raw.finalUrl);
    else if (raw.kind === "http" && raw.status >= 400 && raw.status < 500) robots = { rules: [], crawlDelayMs: 0, sitemaps: [] };
    else
      return failure(
        raw.kind === "timeout" ? "robots.timeout" : "robots.unreachable",
        raw.kind === "timeout" ? "timeout" : "robots",
        `robots.txt could not be checked for ${robotsUrl}: ${raw.message}`,
        { url: robotsUrl, status: raw.status },
      );
  }
  await executeJob(job, config, include, exclude, robots, options.stateDir, {
    deadlineAt,
    signal: options.signal,
  });
  const previous = await readDossier(options.stateDir, job.host);
  markChanges(job.pages, previous);
  if (previous && (job.mode === "diff" || config.sinceLast)) {
    const previousByUrl = new Map(previous.pages.map((page) => [page.url, page]));
    const currentUrls = new Set(job.pages.map((page) => page.url));
    job.diff = {
      new: job.pages.filter((page) => !previousByUrl.has(page.url)).map((page) => page.url),
      changed: job.pages
        .filter((page) => {
          const old = previousByUrl.get(page.url);
          return !!old && old.fingerprint !== page.fingerprint;
        })
        .map((page) => page.url),
      removed: job.complete ? previous.pages.map((page) => page.url).filter((url) => !currentUrls.has(url)) : [],
      unseen: previous.pages.map((page) => page.url).filter((url) => !currentUrls.has(url)),
      previous: true,
    };
  }
  await writeJsonAtomic(jobFile(options.stateDir, job.id), job);
  const dossierPages: DossierPage[] = job.pages
    .filter((page) => page.status === "ok")
    .map((page) => ({
      url: page.url,
      title: page.title,
      section: page.section,
      fingerprint: page.fingerprint,
    }));
  if (previous && !job.complete) {
    const current = new Set(dossierPages.map((page) => page.url));
    for (const old of previous.pages) {
      if (!current.has(old.url)) dossierPages.push(old);
    }
  }
  await writeDossier(options.stateDir, {
    host: job.host,
    seedUrl: job.seedUrl,
    updatedAt: new Date().toISOString(),
    lastJob: job.id,
    pages: dossierPages,
  });
  return buildDigestOutcome(job, config, {
    displayMode: job.mode,
    resumed: true,
    previous,
  });
}

export async function runCrawl(input: CrawlInput, options: { stateDir: string; signal?: AbortSignal }): Promise<CrawlOutcome> {
  const mode = input.mode ?? (input.resume ? "run" : input.url ? "full" : undefined);
  if (input.resume) {
    if (input.mode === "get" || input.mode === "sites" || input.mode === "forget" || input.mode === "map" || input.mode === "plan") {
      return failure("crawl.invalid", "invalid", "resume cannot be combined with a non-executing mode");
    }
    return handleResume(input, options);
  }
  if (!mode) return failure("crawl.invalid", "invalid", "mode is required when url is omitted");
  if (!CRAWL_MODES.includes(mode)) return failure("crawl.invalid", "invalid", `unknown crawl mode: ${String(mode)}`);
  if (mode === "sites") return handleSites(options.stateDir);
  if (mode === "forget") return handleForget(options.stateDir, input);
  if (mode === "get") {
    const config = crawlConfig(input);
    return handleGet(options.stateDir, input, config);
  }
  const config = crawlConfig(input);
  if (mode === "map" || mode === "plan") {
    if (!input.url || !input.url.trim()) return failure("crawl.invalid", "invalid", `url is required for mode=${mode}`);
    const seedUrl = normalizeUrl(input.url);
    if (!seedUrl) return failure("crawl.invalid", "invalid", `invalid or unsupported URL: ${input.url}`);
    return handleMapOrPlan(seedUrl, config, options);
  }
  if (mode === "full" || mode === "run" || mode === "diff") {
    return handleCrawl(input, config, options);
  }
  return failure("crawl.unsupported", "unsupported", `unsupported crawl mode: ${String(mode)}`);
}

export function isCrawlMode(value: unknown): value is CrawlMode {
  return typeof value === "string" && (CRAWL_MODES as readonly string[]).includes(value);
}
