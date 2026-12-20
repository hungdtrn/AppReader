import { useEffect, useRef } from "react";
import { type BookFont, DEFAULTS, type Flow, LIMITS, type ReadingSettings, stepSetting, type Theme } from "./reading-settings";

interface Props {
  settings: ReadingSettings;
  /** PDFs (fixed layout) only use the theme. */
  fixedLayout: boolean;
  onChange: (s: ReadingSettings) => void;
  onClose: () => void;
  focusMode: boolean;
  onFocusMode: (on: boolean) => void;
}

const THEMES: { id: Theme; label: string }[] = [
  { id: "system", label: "Match system" },
  { id: "light", label: "Light" },
  { id: "sepia", label: "Sepia" },
  { id: "dark", label: "Dark" },
];

function Stepper({ label, value, onStep, min, max }: { label: string; value: string; onStep: (d: 1 | -1) => void; min: boolean; max: boolean }) {
  return (
    <div className="rs-row">
      <span>{label}</span>
      <div className="rs-stepper" role="group" aria-label={label}>
        <button type="button" aria-label={`Less ${label.toLowerCase()}`} disabled={min} onClick={() => onStep(-1)}>
          −
        </button>
        <output>{value}</output>
        <button type="button" aria-label={`More ${label.toLowerCase()}`} disabled={max} onClick={() => onStep(1)}>
          +
        </button>
      </div>
    </div>
  );
}

function Choice<T extends string | number>({ label, value, options, onPick }: { label: string; value: T; options: { id: T; label: string }[]; onPick: (v: T) => void }) {
  return (
    <div className="rs-row">
      <span>{label}</span>
      <div className="rs-choice" role="group" aria-label={label}>
        {options.map((o) => (
          <button key={String(o.id)} type="button" aria-pressed={value === o.id} onClick={() => onPick(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The "Aa" popover: theme, font, size, spacing, margins, width, pages or scroll. */
export function ReadingSettingsPanel({ settings: s, fixedLayout, onChange, onClose, focusMode, onFocusMode }: Props) {
  const wide = window.matchMedia("(min-width: 701px)").matches;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      const wrap = ref.current?.parentElement;
      if (wrap && !wrap.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose]);

  const step = (key: keyof typeof LIMITS) => (d: 1 | -1) => onChange(stepSetting(s, key, d));
  const at = (key: keyof typeof LIMITS) => ({ min: s[key] <= LIMITS[key].min, max: s[key] >= LIMITS[key].max });

  return (
    <div ref={ref} className="reading-settings" role="dialog" aria-label="Reading settings">
      <div className="rs-row">
        <span>Theme</span>
        <div className="rs-choice" role="group" aria-label="Theme">
          {THEMES.map((t) => (
            <button key={t.id} type="button" className={`rs-theme ${t.id}`} aria-label={t.label} title={t.label} aria-pressed={s.theme === t.id} onClick={() => onChange({ ...s, theme: t.id })} />
          ))}
        </div>
      </div>
      {fixedLayout ? (
        <p className="hint">PDF pages keep their own layout. In the dark theme they are shown inverted.</p>
      ) : (
        <>
          <Stepper label="Text size" value={`${s.fontScale}%`} onStep={step("fontScale")} {...at("fontScale")} />
          <Choice<BookFont>
            label="Font"
            value={s.font}
            options={[
              { id: "original", label: "Book" },
              { id: "serif", label: "Serif" },
              { id: "sans", label: "Sans" },
            ]}
            onPick={(font) => onChange({ ...s, font })}
          />
          <Stepper label="Line spacing" value={s.lineHeight.toFixed(1)} onStep={step("lineHeight")} {...at("lineHeight")} />
          <Stepper label="Margins" value={`${s.margin}%`} onStep={step("margin")} {...at("margin")} />
          {/* Page width and two columns do nothing on a phone-sized screen. */}
          {wide && <Stepper label="Page width" value={`${s.width}px`} onStep={step("width")} {...at("width")} />}
          <Choice<Flow>
            label="Layout"
            value={s.flow}
            options={[
              { id: "paginated", label: "Pages" },
              { id: "scrolled", label: "Scroll" },
            ]}
            onPick={(flow) => onChange({ ...s, flow })}
          />
          {wide && s.flow === "paginated" && (
            <Choice<1 | 2>
              label="Columns"
              value={s.columns}
              options={[
                { id: 1, label: "One" },
                { id: 2, label: "Two if wide" },
              ]}
              onPick={(columns) => onChange({ ...s, columns })}
            />
          )}
          <Choice<"left" | "justify">
            label="Align"
            value={s.justify ? "justify" : "left"}
            options={[
              { id: "left", label: "Left" },
              { id: "justify", label: "Justify" },
            ]}
            onPick={(v) => onChange({ ...s, justify: v === "justify" })}
          />
        </>
      )}
      <div className="rs-row">
        <span>Focus mode</span>
        <button
          type="button"
          role="switch"
          className="rs-switch"
          aria-checked={focusMode}
          aria-label="Focus mode"
          onClick={() => onFocusMode(!focusMode)}
          title="Hide the toolbar and progress bar while reading (F)"
        >
          <span aria-hidden="true" />
        </button>
      </div>
      <button type="button" className="link rs-reset" onClick={() => onChange({ ...DEFAULTS })}>
        Reset to defaults
      </button>
    </div>
  );
}
