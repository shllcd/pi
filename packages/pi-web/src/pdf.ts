import { extractText, getDocumentProxy } from "unpdf";

import type { ExtractedDocument } from "./document.ts";

export async function extractPdf(bytes: Uint8Array, sourceUrl: string): Promise<ExtractedDocument & { pages: number }> {
  const pdf = await getDocumentProxy(bytes, { useSystemFonts: true, disableFontFace: true });
  let totalPages = 0;
  let text = "";
  let metaLine = "";
  try {
    const result = await extractText(pdf, { mergePages: true });
    totalPages = result.totalPages;
    text = result.text;
    const metadata = await pdf.getMetadata().catch(() => null);
    const info = (metadata?.info || {}) as { Author?: string; CreationDate?: string };
    const author = typeof info.Author === "string" ? info.Author.trim() : "";
    const dateMatch = typeof info.CreationDate === "string" ? info.CreationDate.match(/^D:(\d{4})(\d{2})(\d{2})/) : null;
    const date = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : "";
    metaLine = [author, date].filter(Boolean).join(" \u00b7 ");
  } finally {
    try {
      await pdf.loadingTask.destroy();
    } catch {}
  }
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const blocks = [];
  if (metaLine) blocks.push({ kind: "raw" as const, plain: metaLine, md: metaLine, mdNoLinks: metaLine });
  if (normalized) blocks.push({ kind: "raw" as const, plain: normalized, md: normalized, mdNoLinks: normalized });
  return {
    title: "",
    description: "",
    lang: null,
    blocks,
    links: [],
    sourceUrl,
    contentKind: "Pdf",
    pages: totalPages,
  };
}
