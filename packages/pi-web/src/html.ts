import { parseDocument } from "htmlparser2";

import type { Block, ExtractedDocument, LinkRef } from "./document.ts";

interface DomNode {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
}

interface InlineParts {
  plain: string;
  md: string;
  mdNoLinks: string;
}

interface ExtractContext {
  baseUrl: string;
  links: LinkRef[];
}

const SKIP = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "nav",
  "footer",
  "aside",
  "dialog",
  "button",
  "input",
  "select",
  "textarea",
]);

const INLINE = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
]);

function isTag(node: DomNode): boolean {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function tagName(node: DomNode): string {
  return (node.name || "").toLowerCase();
}

function isHidden(node: DomNode): boolean {
  if (!isTag(node)) return false;
  const attribs = node.attribs || {};
  if (Object.hasOwn(attribs, "hidden")) return true;
  if (attribs["aria-hidden"] === "true") return true;
  const style = (attribs.style || "").replace(/\s+/g, "").toLowerCase();
  return style.includes("display:none") || style.includes("visibility:hidden");
}

function resolveUrl(href: string | undefined, base: string): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || /^javascript:/i.test(trimmed) || trimmed.startsWith("#") || /^data:/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return null;
  }
}

function textOf(node: DomNode | null | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.data || "";
  if (!node.children) return "";
  return node.children.map((child) => textOf(child)).join("");
}

function rawText(node: DomNode): string {
  if (node.type === "text") return node.data || "";
  if (!node.children) return "";
  return node.children
    .map((child) => {
      if (isTag(child) && tagName(child) === "br") return "\n";
      return rawText(child);
    })
    .join("");
}

function findFirst(root: DomNode, predicate: (node: DomNode) => boolean): DomNode | null {
  if (predicate(root)) return root;
  if (!root.children) return null;
  for (const child of root.children) {
    const found = findFirst(child, predicate);
    if (found) return found;
  }
  return null;
}

function findLargest(root: DomNode, predicate: (node: DomNode) => boolean): DomNode | null {
  let best: DomNode | null = null;
  let bestLength = 0;
  const walk = (node: DomNode) => {
    if (isTag(node) && predicate(node)) {
      const length = textOf(node).trim().length;
      if (length > bestLength) {
        best = node;
        bestLength = length;
      }
    }
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return best;
}

function findRoot(body: DomNode): DomNode {
  const main = findFirst(body, (node) => isTag(node) && (tagName(node) === "main" || node.attribs?.role === "main"));
  const article = findLargest(body, (node) => tagName(node) === "article");
  const mainTextLength = main ? textOf(main).trim().length : 0;
  const articleTextLength = article ? textOf(article).trim().length : 0;
  if (article && articleTextLength >= 500 && (!main || articleTextLength >= mainTextLength * 0.1)) return article;
  if (main && mainTextLength >= 120) return main;
  return body;
}

function normalizeInline(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function renderInlineNodes(nodes: DomNode[], ctx: ExtractContext): InlineParts {
  let plain = "";
  let md = "";
  let mdNoLinks = "";
  for (const node of nodes) {
    if (node.type === "text") {
      const text = (node.data || "").replace(/\s+/g, " ");
      plain += text;
      md += text;
      mdNoLinks += text;
      continue;
    }
    if (!isTag(node)) continue;
    const name = tagName(node);
    if (SKIP.has(name) || isHidden(node)) continue;
    const children = node.children || [];
    if (name === "br") {
      plain += " ";
      md += "  \n";
      mdNoLinks += "  \n";
      continue;
    }
    if (name === "img") {
      const alt = normalizeInline(node.attribs?.alt || "");
      const src = resolveUrl(node.attribs?.src, ctx.baseUrl);
      plain += alt ? ` ${alt} ` : "";
      if (src && alt) {
        md += `![${alt}](${src})`;
        mdNoLinks += alt;
      } else if (alt) {
        md += alt;
        mdNoLinks += alt;
      }
      continue;
    }
    const inner = renderInlineNodes(children, ctx);
    if (name === "a" && plain.trim() && !/\s$/.test(plain)) {
      plain += " ";
      md += " ";
      mdNoLinks += " ";
    }
    if (name === "strong" || name === "b") {
      const strongMd = normalizeInline(inner.md);
      const strongNo = normalizeInline(inner.mdNoLinks);
      plain += inner.plain;
      md += strongMd ? `**${strongMd}**` : inner.md;
      mdNoLinks += strongNo ? `**${strongNo}**` : inner.mdNoLinks;
      continue;
    }
    if (name === "em" || name === "i") {
      const emMd = normalizeInline(inner.md);
      const emNo = normalizeInline(inner.mdNoLinks);
      plain += inner.plain;
      md += emMd ? `*${emMd}*` : inner.md;
      mdNoLinks += emNo ? `*${emNo}*` : inner.mdNoLinks;
      continue;
    }
    if (name === "code" || name === "kbd" || name === "samp") {
      const code = normalizeInline(inner.plain).replace(/`/g, "\\`");
      plain += inner.plain;
      if (code) {
        md += `\`${code}\``;
        mdNoLinks += `\`${code}\``;
      }
      continue;
    }
    if (name === "a") {
      const href = resolveUrl(node.attribs?.href, ctx.baseUrl);
      const linkPlain = normalizeInline(inner.plain);
      const linkMd = normalizeInline(inner.mdNoLinks);
      plain += inner.plain;
      mdNoLinks += inner.mdNoLinks;
      if (href) {
        ctx.links.push({ href, text: linkPlain });
        md += linkMd ? `[${linkMd}](${href})` : inner.md;
      } else {
        md += inner.md;
      }
      continue;
    }
    plain += inner.plain;
    md += inner.md;
    mdNoLinks += inner.mdNoLinks;
  }
  return { plain, md, mdNoLinks };
}

function inlineFromNode(node: DomNode, ctx: ExtractContext): InlineParts {
  return renderInlineNodes(node.children || [], ctx);
}

function makeBlock(kind: Block["kind"], parts: InlineParts, extra: Partial<Block> = {}): Block {
  const plain = normalizeInline(parts.plain);
  const md = parts.md
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const mdNoLinks = parts.mdNoLinks
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { kind, plain, md, mdNoLinks, ...extra };
}

function parseTable(table: DomNode, ctx: ExtractContext): Block | null {
  const rows: Array<Array<{ text: string; md: string; th: boolean }>> = [];
  const walkRows = (node: DomNode) => {
    for (const child of node.children || []) {
      if (!isTag(child)) continue;
      const name = tagName(child);
      if (SKIP.has(name)) continue;
      if (name === "tr") {
        const cells: Array<{ text: string; md: string; th: boolean }> = [];
        for (const cell of child.children || []) {
          if (!isTag(cell)) continue;
          const cellName = tagName(cell);
          if (cellName === "td" || cellName === "th") {
            const inner = inlineFromNode(cell, ctx);
            cells.push({ text: normalizeInline(inner.plain), md: normalizeInline(inner.mdNoLinks), th: cellName === "th" });
          }
        }
        if (cells.length) rows.push(cells);
      } else if (name === "thead" || name === "tbody" || name === "tfoot") {
        walkRows(child);
      }
    }
  };
  walkRows(table);
  if (!rows.length) return null;
  const columns = Math.max(...rows.map((row) => row.length));
  const norm = rows.map((row) => Array.from({ length: columns }, (_, i) => row[i] || { text: "", md: "", th: false }));
  const plain = norm.map((row) => row.map((cell) => cell.text).join(" | ")).join("\n");
  const hasHeader = norm[0].some((cell) => cell.th);
  const header = norm[0];
  const mdLines = [
    "| " + header.map((cell) => cell.md).join(" | ") + " |",
    "| " + Array.from({ length: columns }, () => "---").join(" | ") + " |",
  ];
  for (const row of hasHeader ? norm.slice(1) : norm.slice(1)) mdLines.push("| " + row.map((cell) => cell.md).join(" | ") + " |");
  const md = mdLines.join("\n");
  return { kind: "table", plain, md, mdNoLinks: md };
}

function parseList(list: DomNode, ctx: ExtractContext, ordered: boolean): Block | null {
  const items: Array<{ text: string; md: string; mdNoLinks: string; depth: number }> = [];
  const walk = (node: DomNode, depth: number) => {
    for (const child of node.children || []) {
      if (!isTag(child)) continue;
      const name = tagName(child);
      if (SKIP.has(name)) continue;
      if (name === "li") {
        const combined: DomNode[] = [];
        const nested: DomNode[] = [];
        for (const sub of child.children || []) {
          if (isTag(sub) && !INLINE.has(tagName(sub))) nested.push(sub);
          else combined.push(sub);
        }
        const parts = renderInlineNodes(combined, ctx);
        if (normalizeInline(parts.plain) || nested.length) {
          items.push({
            text: normalizeInline(parts.plain),
            md: normalizeInline(parts.md),
            mdNoLinks: normalizeInline(parts.mdNoLinks),
            depth,
          });
        }
        for (const sub of nested) {
          const subName = tagName(sub);
          if (subName === "ul" || subName === "ol") {
            walk(sub, depth + 1);
          } else {
            const subBlocks: Block[] = [];
            handleBlockElement(sub, ctx, subBlocks);
            for (const block of subBlocks) {
              if (block.kind === "list") {
                for (const line of block.plain.split("\n")) {
                  const cleaned = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim();
                  if (cleaned) items.push({ text: cleaned, md: cleaned, mdNoLinks: cleaned, depth: depth + 1 });
                }
              } else if (block.plain) {
                items.push({ text: block.plain, md: block.mdNoLinks, mdNoLinks: block.mdNoLinks, depth: depth + 1 });
              }
            }
          }
        }
      } else if (name === "ul" || name === "ol") {
        walk(child, depth);
      }
    }
  };
  walk(list, 0);
  if (!items.length) return null;
  const plainLines: string[] = [];
  const mdLines: string[] = [];
  const mdNoLines: string[] = [];
  let counter = 0;
  for (const item of items) {
    const indent = "  ".repeat(item.depth);
    const marker = ordered ? `${++counter}.` : "-";
    plainLines.push(`${indent}${item.text}`);
    mdLines.push(`${indent}${marker} ${item.md}`);
    mdNoLines.push(`${indent}${marker} ${item.mdNoLinks}`);
  }
  return { kind: "list", plain: plainLines.join("\n"), md: mdLines.join("\n"), mdNoLinks: mdNoLines.join("\n") };
}

function handleBlockElement(node: DomNode, ctx: ExtractContext, blocks: Block[]): void {
  const name = tagName(node);
  if (SKIP.has(name) || isHidden(node)) return;
  if (/^h[1-6]$/.test(name)) {
    const parts = inlineFromNode(node, ctx);
    const block = makeBlock("heading", parts, { level: Number(name[1]), id: node.attribs?.id || null });
    if (block.plain) blocks.push(block);
    return;
  }
  if (name === "p") {
    const block = makeBlock("paragraph", inlineFromNode(node, ctx));
    if (block.plain) blocks.push(block);
    return;
  }
  if (name === "summary") {
    const block = makeBlock("heading", inlineFromNode(node, ctx), { level: 3 });
    if (block.plain) blocks.push(block);
    return;
  }
  if (name === "pre") {
    const raw = rawText(node).replace(/\r\n/g, "\n").replace(/\t/g, "  ").trim();
    if (raw) blocks.push({ kind: "code", plain: raw, md: `\`\`\`\n${raw}\n\`\`\``, mdNoLinks: `\`\`\`\n${raw}\n\`\`\`` });
    return;
  }
  if (name === "ul" || name === "ol") {
    const list = parseList(node, ctx, name === "ol");
    if (list) blocks.push(list);
    return;
  }
  if (name === "table") {
    const table = parseTable(node, ctx);
    if (table && table.plain) blocks.push(table);
    return;
  }
  if (name === "blockquote") {
    const childBlocks: Block[] = [];
    collectBlocksFromElement(node, ctx, childBlocks);
    if (childBlocks.length) {
      const plain = childBlocks.map((b) => b.plain).join("\n");
      const md = childBlocks
        .map((b) =>
          b.md
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        )
        .join("\n>\n");
      const mdNoLinks = childBlocks
        .map((b) =>
          b.mdNoLinks
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        )
        .join("\n>\n");
      if (plain.trim()) blocks.push({ kind: "quote", plain, md, mdNoLinks });
    }
    return;
  }
  if (name === "hr") {
    blocks.push({ kind: "hr", plain: "", md: "---", mdNoLinks: "---" });
    return;
  }
  if (name === "li") {
    const block = makeBlock("paragraph", inlineFromNode(node, ctx));
    if (block.plain) blocks.push(block);
    return;
  }
  collectBlocksFromElement(node, ctx, blocks);
}

function collectBlocksFromElement(root: DomNode, ctx: ExtractContext, blocks: Block[]): void {
  let inlineBuffer: DomNode[] = [];
  const flush = () => {
    if (!inlineBuffer.length) return;
    const parts = renderInlineNodes(inlineBuffer, ctx);
    inlineBuffer = [];
    const block = makeBlock("paragraph", parts);
    if (block.plain) blocks.push(block);
  };
  for (const child of root.children || []) {
    if (child.type === "text") {
      if ((child.data || "").trim()) inlineBuffer.push(child);
      else if (inlineBuffer.length) inlineBuffer.push(child);
      continue;
    }
    if (!isTag(child)) continue;
    const name = tagName(child);
    if (SKIP.has(name) || isHidden(child)) continue;
    if (!INLINE.has(name)) {
      flush();
      handleBlockElement(child, ctx, blocks);
    } else {
      inlineBuffer.push(child);
    }
  }
  flush();
}

export function extractTextFromHtmlFragment(html: string): string {
  if (!html) return "";
  const doc = parseDocument(html, { decodeEntities: true }) as unknown as DomNode;
  const body = findFirst(doc, (node) => isTag(node) && tagName(node) === "body") || doc;
  return normalizeInline(textOf(body));
}

export function extractHtml(html: string, baseUrl: string): ExtractedDocument {
  const doc = parseDocument(html, { decodeEntities: true }) as unknown as DomNode;
  const ctx: ExtractContext = { baseUrl, links: [] };
  const htmlEl = findFirst(doc, (node) => isTag(node) && tagName(node) === "html");
  const lang = htmlEl?.attribs?.lang || null;
  const titleNode = findFirst(doc, (node) => isTag(node) && tagName(node) === "title");
  const ogTitle = findFirst(
    doc,
    (node) => isTag(node) && tagName(node) === "meta" && (node.attribs?.property || "").toLowerCase() === "og:title",
  );
  const title = ogTitle?.attribs?.content ? normalizeInline(ogTitle.attribs.content) : titleNode ? normalizeInline(textOf(titleNode)) : "";
  let description = "";
  const meta = findFirst(
    doc,
    (node) => isTag(node) && tagName(node) === "meta" && (node.attribs?.name || "").toLowerCase() === "description",
  );
  if (meta?.attribs?.content) description = normalizeInline(meta.attribs.content);
  const body = findFirst(doc, (node) => isTag(node) && tagName(node) === "body") || doc;
  const root = findRoot(body);
  const blocks: Block[] = [];
  collectBlocksFromElement(root, ctx, blocks);
  const cleanBlocks = blocks.filter((b) => b.plain.trim() || b.kind === "hr");
  if (description && !cleanBlocks.some((b) => b.kind === "quote" && b.plain.toLowerCase().includes(description.toLowerCase()))) {
    cleanBlocks.unshift({ kind: "quote", plain: description, md: `> ${description}`, mdNoLinks: `> ${description}` });
  }
  return { title, description, lang, blocks: cleanBlocks, links: ctx.links, sourceUrl: baseUrl, contentKind: "Page" };
}
