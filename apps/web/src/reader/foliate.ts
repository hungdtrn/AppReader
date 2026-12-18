// Typed access to foliate-js, which is served as static files from
// public/foliate-js (see public/foliate-js/VENDORED.md) and loaded at runtime.

export type LangMap = string | Record<string, string>;
export type Contributor = string | { name?: LangMap };

export interface TocItem {
  label: string;
  href: string;
  subitems?: TocItem[];
}

export interface FoliateBook {
  dir?: string;
  rendition?: { layout?: string; spread?: string };
  toc?: TocItem[];
  metadata?: {
    title?: LangMap;
    author?: Contributor | Contributor[];
    language?: string | string[];
  };
  getCover?(): Promise<Blob | null> | Blob | null;
  sections?: { cfi?: string; createDocument?(): Promise<globalThis.Document> }[];
}

/** A drawn annotation: `value` is its CFI; other fields are ours. */
export interface Annotation {
  value: string;
  color?: string;
}

export interface Resolved {
  index: number;
  anchor: (doc: globalThis.Document) => Range | Element;
}

export interface RelocateDetail {
  fraction: number;
  cfi: string;
  range?: Range;
  tocItem?: { label?: string; href?: string };
  pageItem?: { label?: string };
  location?: { current: number; next: number; total: number };
  section?: { current: number; total: number };
  /** Estimated minutes left in this section and in the book. */
  time?: { section: number; total: number };
}

export interface FoliateRenderer extends HTMLElement {
  setStyles?(css: string): void;
  getContents(): { doc: globalThis.Document; index?: number }[];
}

/** The <foliate-view> element. */
export interface FoliateView extends HTMLElement {
  book: FoliateBook;
  renderer: FoliateRenderer;
  isFixedLayout: boolean;
  lastLocation: RelocateDetail | null;
  open(book: File | Blob | string | FoliateBook): Promise<void>;
  init(options: { lastLocation?: string | number | null; showTextStart?: boolean }): Promise<void>;
  close(): void;
  goTo(target: string | number): Promise<unknown>;
  goToFraction(fraction: number): Promise<void>;
  goLeft(): Promise<void>;
  goRight(): Promise<void>;
  prev(): Promise<void>;
  next(): Promise<void>;
  getCFI(index: number, range: Range): string;
  getSectionFractions(): number[];
  deselect(): void;
  addAnnotation(a: Annotation): Promise<unknown>;
  deleteAnnotation(a: Annotation): Promise<unknown>;
  resolveCFI(cfi: string): Resolved;
}

interface FoliateModule {
  makeBook(file: File | Blob | string): Promise<FoliateBook>;
}

let loading: Promise<FoliateModule> | null = null;

/** Loads foliate-js once (it registers the <foliate-view> element). */
export function loadFoliate(): Promise<FoliateModule> {
  loading ??= import(/* @vite-ignore */ new URL("foliate-js/view.js", document.baseURI).href) as Promise<FoliateModule>;
  return loading;
}

export async function createView(): Promise<FoliateView> {
  await loadFoliate();
  return document.createElement("foliate-view") as FoliateView;
}

export function formatLang(value: LangMap | undefined): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  return Object.values(value)[0] ?? "";
}

export function formatContributors(value: Contributor | Contributor[] | undefined): string {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((c) => (typeof c === "string" ? c : formatLang(c?.name)))
    .filter(Boolean)
    .join(", ");
}
