import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isDesktop } from "../platform/platform";
import { type Bounds, canEmbed, desktopView, ENGINES, type Engine, loadWebSettings, saveWebSettings, searchUrl, type WebSearchSettings } from "../web/web-search";

interface Props {
  /** What to search for when the pane opens. */
  query: string;
  onBack: () => void;
}

function boundsOf(el: HTMLElement): Bounds {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/**
 * Search the internet in the side panel: a real search page, no AI. On the
 * desktop app a browser view sits exactly over `.web-view`; in the web version
 * an iframe shows your SearXNG, or the search opens in a new tab.
 */
export function WebPane({ query, onBack }: Props) {
  const [settings, setSettings] = useState<WebSearchSettings>(loadWebSettings);
  const [showSettings, setShowSettings] = useState(() => searchUrl(loadWebSettings(), "x") === null);
  const [typed, setTyped] = useState(query);
  const [url, setUrl] = useState<string | null>(() => searchUrl(settings, query));
  const [address, setAddress] = useState(url ?? "");
  const [loading, setLoading] = useState(false);
  const [openedInTab, setOpenedInTab] = useState<string | null>(null);
  // Bumped on every search, so the same words again reload the page.
  const [nonce, setNonce] = useState(0);
  const area = useRef<HTMLDivElement>(null);
  const embed = canEmbed(settings);
  // The desktop view is native: it can't sit under HTML, so it is hidden while settings are open.
  const viewShown = isDesktop && url !== null && !showSettings;

  // Desktop: show the browser view over the placeholder, and keep it there.
  useLayoutEffect(() => {
    if (!isDesktop) return;
    const el = area.current;
    if (!viewShown || !el || !url) {
      void desktopView.hide();
      return;
    }
    void desktopView.open(url, boundsOf(el));
    const place = () => void desktopView.place(boundsOf(el));
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [url, nonce, viewShown]);

  useEffect(() => {
    if (!isDesktop) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void desktopView
      .onPage((u, isLoading) => {
        setAddress(u);
        setLoading(isLoading);
      })
      .then((s) => (gone ? s() : (stop = s)));
    return () => {
      gone = true;
      stop?.();
      void desktopView.hide();
    };
  }, []);

  // Web version without an embeddable engine: open the search in a new tab.
  useEffect(() => {
    if (isDesktop || embed || !url) return;
    window.open(url, "_blank", "noopener,noreferrer");
    setOpenedInTab(url);
  }, [url, nonce, embed]);

  const go = (text: string, s = settings) => {
    const next = searchUrl(s, text);
    if (!next) {
      setShowSettings(true);
      return;
    }
    setAddress(next);
    setUrl(next);
    setNonce((n) => n + 1);
  };

  return (
    <div className="web-pane">
      <form
        className="web-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          go(typed);
        }}
      >
        <button type="button" className="link web-chat" onClick={onBack} title="Back to search & ask">
          ← Chat
        </button>
        {isDesktop && (
          <>
            <button type="button" className="link" aria-label="Back" title="Back" onClick={() => void desktopView.go("back")}>
              ‹
            </button>
            <button type="button" className="link" aria-label="Forward" title="Forward" onClick={() => void desktopView.go("forward")}>
              ›
            </button>
          </>
        )}
        <button
          type="button"
          className="link"
          aria-label="Reload"
          title="Reload"
          onClick={() => {
            if (isDesktop) void desktopView.go("reload");
            else setNonce((n) => n + 1);
          }}
        >
          ⟳
        </button>
        <input
          type="search"
          className="web-query"
          value={typed}
          aria-label="Search the internet"
          placeholder="Search the internet, or type an address"
          onChange={(e) => setTyped(e.target.value)}
        />
        <button type="button" className="link web-settings-button" aria-label="Search engine" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)} title="Search engine">
          ⚙
        </button>
      </form>
      <div className="web-address" title={address}>
        {loading && <span className="web-loading">Loading… </span>}
        {address}
      </div>
      {showSettings && (
        <WebSettingsForm
          current={settings}
          onSave={(next) => {
            saveWebSettings(next);
            setSettings(next);
            setShowSettings(false);
            go(typed || query, next);
          }}
          onCancel={() => setShowSettings(false)}
        />
      )}
      {!showSettings && url && embed && !isDesktop && (
        <iframe
          key={nonce}
          className="web-frame"
          title="Web search"
          src={url}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
        />
      )}
      {!showSettings && isDesktop && <div ref={area} className="web-view" aria-label="Web page" />}
      {!showSettings && openedInTab && !embed && (
        <div className="web-tab-note">
          <p>Opened the search in a new browser tab.</p>
          <p>
            Most search sites can’t be shown inside a web page. To search right here in the panel, set up your own{" "}
            <button type="button" className="link" onClick={() => setShowSettings(true)}>
              SearXNG address
            </button>{" "}
            or use the desktop app.
          </p>
        </div>
      )}
    </div>
  );
}

function WebSettingsForm({ current, onSave, onCancel }: { current: WebSearchSettings; onSave: (s: WebSearchSettings) => void; onCancel: () => void }) {
  const [s, setS] = useState(current);
  const ready = searchUrl(s, "x") !== null;
  return (
    <form
      className="web-settings"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSave(s);
      }}
    >
      <label>
        Search with
        <select value={s.engine} onChange={(e) => setS({ ...s, engine: e.target.value as Engine })}>
          {ENGINES.map((e) => (
            <option key={e.id} value={e.id}>
              {e.label}
            </option>
          ))}
        </select>
      </label>
      {!isDesktop && (s.engine === "google" || s.engine === "duckduckgo" || s.engine === "bing") && (
        <p className="hint">This site can’t be shown inside a web page, so searches open in a new tab. The desktop app shows it in the panel.</p>
      )}
      {s.engine === "searxng" && (
        <label>
          SearXNG address
          <input type="url" value={s.searxng} placeholder="http://localhost:8080" onChange={(e) => setS({ ...s, searxng: e.target.value })} />
        </label>
      )}
      {s.engine === "custom" && (
        <label>
          Search address (%s = your words)
          <input type="url" value={s.custom} placeholder="https://example.com/search?q=%s" onChange={(e) => setS({ ...s, custom: e.target.value })} />
        </label>
      )}
      <div className="row">
        <button type="submit" className="primary" disabled={!ready}>
          Save
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
