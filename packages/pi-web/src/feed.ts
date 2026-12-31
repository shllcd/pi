import { parseDocument } from "htmlparser2";

import type { Block, ExtractedDocument } from "./document.ts";
import { extractTextFromHtmlFragment } from "./html.ts";

interface XmlNode {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: XmlNode[];
}

function localName(node: XmlNode): string {
  const name = (node.name || "").toLowerCase();
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function isElement(node: XmlNode): boolean {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function textContent(node: XmlNode): string {
  if (node.type === "text") return node.data || "";
  if (!node.children) return "";
  return node.children.map((child) => textContent(child)).join("");
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function childElements(node: XmlNode, name?: string): XmlNode[] {
  const result: XmlNode[] = [];
  for (const child of node.children || []) {
    if (!isElement(child)) continue;
    if (!name || localName(child) === name) result.push(child);
  }
  return result;
}

function firstChildText(node: XmlNode, name: string): string {
  const element = childElements(node, name.toLowerCase())[0];
  return element ? clean(textContent(element)) : "";
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  const result: XmlNode[] = [];
  const walk = (current: XmlNode) => {
    for (const child of current.children || []) {
      if (!isElement(child)) continue;
      if (localName(child) === name) result.push(child);
      walk(child);
    }
  };
  walk(node);
  return result;
}

function firstDescendant(node: XmlNode, name: string): XmlNode | null {
  return descendants(node, name)[0] || null;
}

function summaryText(node: XmlNode, names: string[]): string {
  for (const name of names) {
    const element = firstDescendant(node, name);
    if (!element) continue;
    const raw = textContent(element);
    const plain = /<[a-z][\s\S]*>/i.test(raw) ? extractTextFromHtmlFragment(raw) : clean(raw);
    if (plain) return plain;
  }
  return "";
}

function atomLink(entry: XmlNode): string {
  const links = childElements(entry, "link");
  const alternate = links.find((link) => !link.attribs?.rel || link.attribs.rel === "alternate");
  const chosen = alternate || links[0];
  return chosen?.attribs?.href || clean(textContent(chosen || {}));
}

function headingBlock(level: number, title: string, link: string): Block {
  const md = link ? `[${title}](${link})` : title;
  return {
    kind: "heading",
    level,
    plain: title,
    md,
    mdNoLinks: title,
  };
}

function textBlock(kind: Block["kind"], text: string, markdown = text): Block {
  return { kind, plain: text, md: markdown, mdNoLinks: markdown };
}

export function extractFeed(xml: string, baseUrl: string): ExtractedDocument {
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true }) as unknown as XmlNode;
  const rss = firstDescendant(doc, "rss");
  const feed = rss ? firstDescendant(rss, "channel") || rss : firstDescendant(doc, "feed");
  const root = feed || doc;
  const title = firstChildText(root, "title") || baseUrl;
  const description = firstChildText(root, "description") || firstChildText(root, "subtitle");
  const blocks: Block[] = [headingBlock(1, title, "")];
  if (description) blocks.push({ kind: "quote", plain: description, md: `> ${description}`, mdNoLinks: `> ${description}` });
  const items = rss ? childElements(root, "item") : childElements(root, "entry");
  for (const item of items.slice(0, 100)) {
    const itemTitle = firstChildText(item, "title") || "Untitled";
    const link = rss ? firstChildText(item, "link") : atomLink(item);
    const date = rss ? firstChildText(item, "pubDate") : firstChildText(item, "published") || firstChildText(item, "updated");
    const summary = summaryText(item, rss ? ["description", "encoded", "content"] : ["summary", "content"]);
    blocks.push(headingBlock(2, itemTitle, link));
    const metaParts = [];
    if (date) metaParts.push(date);
    if (link) metaParts.push(link);
    if (metaParts.length) blocks.push(textBlock("paragraph", metaParts.join("\n")));
    if (summary) blocks.push(textBlock("paragraph", summary));
  }
  return { title: "", description, lang: null, blocks, links: [], sourceUrl: baseUrl, contentKind: "Listing" };
}
