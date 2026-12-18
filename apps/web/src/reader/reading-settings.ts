/**
 * Reading settings: how book text looks and flows. Kept per device (not in
 * the vault), and the same for every book. PDFs keep their own look; only
 * the theme applies to them.
 */
export type Theme = "system" | "light" | "sepia" | "dark";
export type BookFont = "original" | "serif" | "sans";
export type Flow = "paginated" | "scrolled";

export interface ReadingSettings {
  theme: Theme;
  font: BookFont;
  /** Text size, percent. */
  fontScale: number;
  lineHeight: number;
  /** Space between and around columns, percent of the page width. */
  margin: number;
  /** Widest a column of text may get, px. */
  width: number;
  /** One page, or two side by side when the window is wide enough. */
  columns: 1 | 2;
  flow: Flow;
  justify: boolean;
}

export const DEFAULTS: ReadingSettings = {
  theme: "system",
  font: "original",
  fontScale: 100,
  lineHeight: 1.6,
  margin: 6,
  width: 720,
  columns: 2,
  flow: "paginated",
  justify: false,
};

export const LIMITS = {
  fontScale: { min: 70, max: 200, step: 10 },
  lineHeight: { min: 1.2, max: 2.2, step: 0.1 },
  margin: { min: 2, max: 16, step: 2 },
  width: { min: 480, max: 1200, step: 80 },
} as const;

const KEY = "appreader.reading";
const OLD_FONT_KEY = "appreader.fontScale";

const clamp = (v: number, { min, max }: { min: number; max: number }) => Math.min(max, Math.max(min, v));

export function loadReadingSettings(): ReadingSettings {
  let saved: Partial<ReadingSettings> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
  } catch {}
  const old = Number(localStorage.getItem(OLD_FONT_KEY));
  const s = { ...DEFAULTS, ...(old ? { fontScale: old } : {}), ...saved };
  return {
    ...s,
    fontScale: clamp(Number(s.fontScale) || DEFAULTS.fontScale, LIMITS.fontScale),
    lineHeight: Math.round(clamp(Number(s.lineHeight) || DEFAULTS.lineHeight, LIMITS.lineHeight) * 10) / 10,
    margin: clamp(Number(s.margin) || DEFAULTS.margin, LIMITS.margin),
    width: clamp(Number(s.width) || DEFAULTS.width, LIMITS.width),
    columns: s.columns === 1 ? 1 : 2,
    flow: s.flow === "scrolled" ? "scrolled" : "paginated",
    theme: (["system", "light", "sepia", "dark"] as const).includes(s.theme) ? s.theme : "system",
    font: (["original", "serif", "sans"] as const).includes(s.font) ? s.font : "original",
    justify: !!s.justify,
  };
}

export function saveReadingSettings(s: ReadingSettings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
  localStorage.removeItem(OLD_FONT_KEY);
}

/** One step up or down within the limits (e.g. A+). */
export function stepSetting(s: ReadingSettings, key: keyof typeof LIMITS, dir: 1 | -1): ReadingSettings {
  const lim = LIMITS[key];
  const next = Math.round((s[key] + dir * lim.step) * 10) / 10;
  return { ...s, [key]: clamp(next, lim) };
}

/** The theme actually shown ("system" follows the operating system). */
export function resolvedTheme(theme: Theme): Exclude<Theme, "system"> {
  if (theme !== "system") return theme;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const PALETTE: Record<Exclude<Theme, "system">, { text: string; link: string }> = {
  light: { text: "#1d2430", link: "#1f3a5f" },
  sepia: { text: "#4a3a2a", link: "#7a4f2a" },
  dark: { text: "#dfe3ea", link: "#9cc3f5" },
};

const FONTS: Record<Exclude<BookFont, "original">, string> = {
  serif: `Georgia, "Iowan Old Style", "Noto Serif", "Times New Roman", serif`,
  sans: `system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif`,
};

/** CSS put into each book page (reflowable books: EPUB, MOBI, FB2…). */
export function bookCSS(s: ReadingSettings): string {
  const theme = resolvedTheme(s.theme);
  const c = PALETTE[theme];
  const text = "p, li, blockquote, dd, dt, td, th, h1, h2, h3, h4, h5, h6, span, div, section, article, em, strong, b, i";
  return `
    html { color-scheme: ${theme === "dark" ? "dark" : "light"}; font-size: ${s.fontScale}% !important; color: ${c.text} !important; background: transparent !important; }
    body { background: transparent !important; }
    ${theme === "light" ? "" : `${text} { color: inherit !important; background-color: transparent !important; }`}
    a:link, a:visited { color: ${c.link} !important; }
    ${s.font === "original" ? "" : `body, ${text}, a { font-family: ${FONTS[s.font]} !important; }`}
    p, li, blockquote, dd {
      line-height: ${s.lineHeight} !important;
      hyphens: auto;
      -webkit-hyphens: auto;
      widows: 2;
    }
    ${s.justify ? "p { text-align: justify !important; }" : ""}
    pre { white-space: pre-wrap !important; }
    ::selection { background: rgba(242, 201, 76, 0.45); }
  `;
}

/** The foliate renderer's layout attributes for these settings. */
export function layoutAttributes(s: ReadingSettings): Record<string, string> {
  return {
    flow: s.flow,
    "max-inline-size": `${s.width}px`,
    gap: `${s.margin}%`,
    margin: "48px",
    "max-column-count": String(s.columns),
  };
}

/** Colours the whole app for the theme (the book pages get bookCSS). */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  if (resolvedTheme(theme) === "dark") root.dataset.pdfDark = "";
  else delete root.dataset.pdfDark;
}
