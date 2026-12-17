// Reads a book's text as blocks for the search index: EPUB-like books by
// section and paragraph (each with a CFI to jump to), PDFs by page.

import type { Block, Document, Vault } from "@appreader/core";
import type { FoliateBook, TocItem } from "../reader/foliate";
import { formatLang, loadFoliate } from "../reader/foliate";
import { readBookFile } from "../reader/metadata";

interface CFIModule {
  fromRange(range: Range): string;
  joinIndir(...xs: string[]): string;
  fake: { fromIndex(index: number): string };
}

interface PdfJs {
  getDocument(src: { data: Uint8Array; isEvalSupported?: boolean }): {
    promise: Promise<{
      numPages: number;
      getPage(n: number): Promise<{ getTextContent(): Promise<{ items: { str?: string; hasEOL?: boolean }[] }> }>;
      destroy(): Promise<void>;
    }>;
  };
}

const foliateURL = (path: string) => new URL(`foliate-js/${path}`, document.baseURI).href;

let cfiModule: Promise<CFIModule> | null = null;
function loadCFI(): Promise<CFIModule> {
  cfiModule ??= import(/* @vite-ignore */ foliateURL("epubcfi.js")) as Promise<CFIModule>;
  return cfiModule;
}

async function loadPdfJs(): Promise<PdfJs> {
  // foliate's PDF adapter loads pdf.js and sets up its worker.
  await import(/* @vite-ignore */ foliateURL("pdf.js"));
  return (globalThis as unknown as { pdfjsLib: PdfJs }).pdfjsLib;
}

/** Location of a PDF page, for search results. */
export const pageLocation = (index: number) => `page:${index}`;

const BLOCKS = "p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, dt, dd, figcaption, td, th";
const HEADINGS = /^H[1-6]$/;

const yieldToUI = () => new Promise((r) => setTimeout(r, 0));

/** Section index → top-level table-of-contents label. */
async function tocLabels(book: FoliateBook & { splitTOCHref?(href: string): Promise<[number, unknown]> | [number, unknown] }) {
  const labels = new Map<number, string>();
  const walk = async (items: TocItem[] | undefined) => {
    for (const item of items ?? []) {
      try {
        const [index] = (await book.splitTOCHref?.(item.href)) ?? [-1];
        if (typeof index === "number" && index >= 0 && !labels.has(index)) labels.set(index, item.label);
      } catch {
        // ignore broken entries
      }
      await walk(item.subitems);
    }
  };
  await walk(book.toc);
  return labels;
}

export async function readBookBlocks(vault: Vault, doc: Document): Promise<Block[]> {
  const file = await readBookFile(vault, doc);
  if (doc.format === "pdf") return readPdf(new Uint8Array(await file.arrayBuffer()));

  const book = (await (await loadFoliate()).makeBook(file)) as FoliateBook & { splitTOCHref?(href: string): Promise<[number, unknown]> };
  const CFI = await loadCFI();
  const labels = await tocLabels(book);
  const blocks: Block[] = [];
  const sections = book.sections ?? [];
  let currentLabel = formatLang(book.metadata?.title) || doc.title;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (!section?.createDocument) continue;
    let sdoc: globalThis.Document;
    try {
      sdoc = await section.createDocument();
    } catch {
      continue;
    }
    if (labels.has(i)) currentLabel = labels.get(i) as string;
    let heading = currentLabel;
    const base = section.cfi ?? CFI.fake.fromIndex(i);
    for (const el of Array.from(sdoc.querySelectorAll(BLOCKS))) {
      if (el.querySelector(BLOCKS)) continue; // only the innermost blocks
      const text = el.textContent?.replace(/\s+/g, " ").trim() ?? "";
      if (!text) continue;
      if (HEADINGS.test(el.tagName.toUpperCase()) && !labels.has(i)) heading = text;
      const range = sdoc.createRange();
      range.selectNodeContents(el);
      range.collapse(true);
      let location: string | undefined;
      try {
        location = CFI.joinIndir(base, CFI.fromRange(range));
      } catch {
        location = base;
      }
      blocks.push({ text, section: heading, location });
    }
    await yieldToUI();
  }
  return blocks;
}

async function readPdf(data: Uint8Array): Promise<Block[]> {
  const pdfjs = await loadPdfJs();
  const pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const blocks: Block[] = [];
  try {
    for (let i = 0; i < pdf.numPages; i++) {
      const content = await (await pdf.getPage(i + 1)).getTextContent();
      let text = "";
      for (const item of content.items) {
        text += item.str ?? "";
        text += item.hasEOL ? "\n" : "";
      }
      // Paragraphs: blank lines, or lines ending a sentence.
      for (const p of text.split(/\n\s*\n|(?<=[.!?])\n/)) {
        const t = p.replace(/\s+/g, " ").trim();
        if (t) blocks.push({ text: t, section: `Page ${i + 1}`, location: pageLocation(i) });
      }
      if (i % 5 === 4) await yieldToUI();
    }
  } finally {
    await pdf.destroy();
  }
  return blocks;
}
