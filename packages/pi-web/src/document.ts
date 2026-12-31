export type BlockKind = "heading" | "paragraph" | "list" | "code" | "table" | "quote" | "hr" | "raw";

export interface Block {
  kind: BlockKind;
  plain: string;
  md: string;
  mdNoLinks: string;
  level?: number;
  id?: string | null;
}

export interface LinkRef {
  href: string;
  text: string;
}

export interface ExtractedDocument {
  title: string;
  description: string;
  lang: string | null;
  blocks: Block[];
  links: LinkRef[];
  sourceUrl: string;
  contentKind: string;
}

export interface ViewOptions {
  links?: boolean;
  titlePrefix?: boolean;
}

export interface SectionOutline {
  id: string;
  level: number;
  text: string;
  index: number;
  charCount: number;
}

export interface Sections {
  outline: SectionOutline[];
  resolveSection: (name: string) => { heading: SectionOutline; blocks: Block[]; indices: number[] } | null;
  pathForHeadingIndex: (index: number) => SectionOutline[];
}

function blockMarkdown(block: Block, links: boolean): string {
  const body = links ? block.md : block.mdNoLinks;
  if (block.kind === "heading") return `${"#".repeat(block.level ?? 2)} ${body}`;
  return body;
}

export function renderBlocks(blocks: Block[], links: boolean, title = "", titlePrefix = true): string {
  const parts: string[] = [];
  const hasTitleHeading = blocks.some((b) => b.kind === "heading" && (b.level ?? 2) === 1 && b.plain.toLowerCase() === title.toLowerCase());
  if (titlePrefix && title && !hasTitleHeading) parts.push(`# ${title}`);
  for (const block of blocks) {
    const md = blockMarkdown(block, links);
    if (md && md.trim()) parts.push(md);
  }
  return parts
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function renderBody(doc: ExtractedDocument, options: ViewOptions = {}): string {
  return renderBlocks(doc.blocks, !!options.links, doc.title, options.titlePrefix ?? true);
}

export function buildSections(doc: ExtractedDocument): Sections {
  const outline: SectionOutline[] = [];
  const headingByIndex = new Map<number, SectionOutline>();
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i];
    if (b.kind !== "heading") continue;
    const h: SectionOutline = {
      id: `s${outline.length + 1}`,
      level: b.level ?? 2,
      text: b.plain,
      index: i,
      charCount: 0,
    };
    outline.push(h);
    headingByIndex.set(i, h);
  }
  for (const h of outline) {
    let total = 0;
    for (let j = h.index; j < doc.blocks.length; j++) {
      const b = doc.blocks[j];
      if (j > h.index && b.kind === "heading" && (b.level ?? 2) <= h.level) break;
      total += b.plain.length + (b.kind === "heading" ? 4 : 0);
    }
    h.charCount = total;
  }
  const sectionFor = (h: SectionOutline) => {
    const indices: number[] = [];
    let end = doc.blocks.length;
    for (let j = h.index + 1; j < doc.blocks.length; j++) {
      const b = doc.blocks[j];
      if (b.kind === "heading" && (b.level ?? 2) <= h.level) {
        end = j;
        break;
      }
    }
    for (let j = h.index; j < end; j++) indices.push(j);
    return { heading: h, blocks: indices.map((idx) => doc.blocks[idx]), indices };
  };
  const resolveSection = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    if (/^s\d+$/i.test(trimmed)) {
      const h = outline.find((x) => x.id === trimmed.toLowerCase());
      return h ? sectionFor(h) : null;
    }
    const lower = trimmed.toLowerCase();
    const exact = outline.find((h) => h.text.toLowerCase() === lower);
    if (exact) return sectionFor(exact);
    const partial = outline.find((h) => h.text.toLowerCase().includes(lower));
    return partial ? sectionFor(partial) : null;
  };
  const pathForHeadingIndex = (index: number): SectionOutline[] => {
    const stack: SectionOutline[] = [];
    for (const h of outline) {
      if (h.index > index) break;
      while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
      stack.push(h);
    }
    return stack;
  };
  return { outline, resolveSection, pathForHeadingIndex };
}

export function renderToc(doc: ExtractedDocument): string {
  const { outline } = buildSections(doc);
  if (!outline.length) return doc.title ? `# ${doc.title}` : "";
  const lines = outline.map((h) => `${"  ".repeat(Math.max(0, h.level - 1))}- [${h.id}] ${h.text} · ${h.charCount}`);
  const parts = [];
  if (doc.title) parts.push(`# ${doc.title}`);
  parts.push(lines.join("\n"));
  return parts.join("\n\n");
}

export function renderSection(doc: ExtractedDocument, name: string): { body: string; sectionId: string | null } {
  const sections = buildSections(doc);
  const resolved = sections.resolveSection(name);
  if (!resolved) return { body: renderToc(doc), sectionId: null };
  const body = renderBlocks(resolved.blocks, false, "", false);
  const title =
    doc.title && !(resolved.heading.level === 1 && resolved.heading.text.toLowerCase() === doc.title.toLowerCase())
      ? `# ${doc.title}\n\n`
      : "";
  return { body: (title + body).trim(), sectionId: resolved.heading.id };
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "what",
  "when",
  "where",
  "which",
  "how",
  "why",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "about",
  "after",
  "before",
  "between",
  "under",
  "over",
  "your",
  "you",
  "its",
  "it's",
  "their",
  "there",
  "then",
  "than",
  "also",
  "but",
  "not",
  "all",
  "any",
  "more",
  "most",
  "some",
]);

function tokenize(text: string): string[] {
  return [...text.toLowerCase().matchAll(/[\p{L}\p{N}][\p{L}\p{N}_'-]*/gu)]
    .map((m) => m[0].replace(/^['-]+|['-]+$/g, ""))
    .filter((t) => t.length >= 2);
}

export function normalizeMatchText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function renderFocus(doc: ExtractedDocument, query: string, maxPassages = 12): string {
  const sections = buildSections(doc);
  const qNorm = normalizeMatchText(query);
  const qTokens = [...new Set(tokenize(query).filter((t) => !STOP_WORDS.has(t)))];
  const passages: Array<{ index: number; block: Block; score: number; path: SectionOutline[]; text: string }> = [];
  for (let i = 0; i < doc.blocks.length; i++) {
    const block = doc.blocks[i];
    if (block.kind === "heading" || block.kind === "hr") continue;
    if (!block.plain.trim()) continue;
    const path = sections.pathForHeadingIndex(i);
    const textNorm = normalizeMatchText(block.plain);
    let score = 0;
    if (qNorm && textNorm.includes(qNorm)) score += 8;
    for (const term of qTokens) {
      if (!term) continue;
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const count = (textNorm.match(new RegExp(escaped, "g")) || []).length;
      if (count > 0) score += Math.min(count, 3) * 2;
    }
    if (score === 0 && path.length) {
      const pathText = normalizeMatchText(path.map((h) => h.text).join(" "));
      for (const term of qTokens) {
        if (pathText.includes(term)) score += 1;
      }
    }
    if (score > 0) passages.push({ index: i, block, score, path, text: textNorm });
  }
  const absent = qTokens.filter((t) => !normalizeMatchText(doc.blocks.map((b) => b.plain).join(" ")).includes(t));
  if (!passages.length) {
    const outline = renderToc(doc);
    return `*[focus "${query.replace(/"/g, '\\"')}": no matching passages${absent.length ? `; absent: ${absent.join(", ")}` : ""}]*\n\n${outline}`;
  }
  passages.sort((a, b) => b.score - a.score || a.index - b.index);
  const kept = passages.slice(0, maxPassages);
  const lines = [
    `*[focus "${query.replace(/"/g, '\\"')}": ${kept.length} of ${passages.length} passages, best first${absent.length ? `; absent: ${absent.join(", ")}` : ""}]*`,
  ];
  let lastPath = "";
  for (const item of kept) {
    const path = item.path.length ? `§${item.path[item.path.length - 1].id} · ${item.path.map((h) => h.text).join(" › ")}` : "Document";
    if (path !== lastPath) {
      lines.push(`\n### ${path}`);
      lastPath = path;
    }
    lines.push(blockMarkdown(item.block, false));
  }
  const title = doc.title ? `# ${doc.title}\n\n` : "";
  return title + lines.join("\n\n");
}

export interface MustContainResult {
  body: string;
  verdict: "match" | "partial" | "no_match";
  found: number;
  total: number;
}

function parseRegexTerm(term: string): RegExp | null {
  if (!/^\/.*\/[a-z]*$/s.test(term)) return null;
  const lastSlash = term.lastIndexOf("/");
  const pattern = term.slice(1, lastSlash);
  let flags = term.slice(lastSlash + 1).toLowerCase();
  let cleaned = pattern;
  if (flags.includes("x")) {
    flags = flags.replace(/x/g, "");
    cleaned = pattern.replace(/\s+/g, "");
  }
  const jsFlags = new Set<string>();
  for (const f of flags) if ("imsu".includes(f)) jsFlags.add(f);
  return new RegExp(cleaned, [...jsFlags].join(""));
}

export function renderMustContain(doc: ExtractedDocument, termsInput: string | string[], sectionName?: string): MustContainResult {
  const terms = Array.isArray(termsInput) ? termsInput : [termsInput];
  const sections = buildSections(doc);
  const section = sectionName ? sections.resolveSection(sectionName) : null;
  const blocks = section ? section.blocks : doc.blocks;
  const plain = blocks.map((b) => b.plain).join("\n");
  const normalized = normalizeMatchText(plain);
  const lines: string[] = [];
  let found = 0;
  const details: string[] = [];
  for (const term of terms) {
    const text = String(term);
    const rx = parseRegexTerm(text);
    let count = 0;
    let matchIndex = -1;
    if (rx) {
      const global = new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : rx.flags + "g");
      const matches = [...plain.matchAll(global)];
      count = matches.length;
      if (matches[0]) matchIndex = matches[0].index ?? -1;
    } else {
      const needle = normalizeMatchText(text);
      if (needle) {
        let from = 0;
        while (true) {
          const idx = normalized.indexOf(needle, from);
          if (idx < 0) break;
          count++;
          if (matchIndex < 0) matchIndex = idx;
          from = idx + Math.max(1, needle.length);
        }
      }
    }
    if (count > 0) found++;
    let nearMiss = "";
    if (count === 0 && !rx) {
      const words = tokenize(text).filter((w) => !STOP_WORDS.has(w));
      const present = words.filter((w) => normalized.includes(w));
      if (present.length === words.length && words.length > 0) nearMiss = ` (all words appear separately; phrase not adjacent)`;
      else if (present.length > 0) nearMiss = ` (only ${present.length}/${words.length} words appear)`;
    }
    if (count > 0) {
      const start = Math.max(0, matchIndex - 120);
      const end = Math.min(plain.length, (matchIndex >= 0 ? matchIndex : 0) + normalizeMatchText(text).length + 190);
      const excerpt = plain.slice(start, end).replace(/\s+/g, " ").trim();
      details.push(`+ "${text}" \u00d7${count} in ${section ? `\u00a7${section.heading.id}` : "\u00a7s1"}\n  \u2026${excerpt}\u2026`);
    } else {
      details.push(`- "${text}" not found${nearMiss}`);
    }
  }
  const verdict: MustContainResult["verdict"] = found === terms.length ? "match" : found > 0 ? "partial" : "no_match";
  lines.push(`must_contain: ${verdict.toUpperCase().replace("_", " ")} ${found}/${terms.length}`);
  lines.push(details.join("\n"));
  const title = doc.title ? `# ${doc.title}\n\n` : "";
  return { body: title + lines.join("\n\n"), verdict, found, total: terms.length };
}

export function truncateBody(
  body: string,
  maxChars: number,
  offset: number,
): { text: string; nextOffset: number | null; complete: boolean } {
  const start = Math.max(0, Math.floor(offset || 0));
  const limit = Math.max(1, Math.floor(maxChars || 16000));
  if (start >= body.length) return { text: "", nextOffset: null, complete: true };
  const end = Math.min(body.length, start + limit);
  const nextOffset = end < body.length ? end : null;
  const text =
    nextOffset === null ? body.slice(start, end) : `${body.slice(start, end)}\n\n*[truncated: continue with offset=${nextOffset}]*`;
  return { text, nextOffset, complete: nextOffset === null };
}
