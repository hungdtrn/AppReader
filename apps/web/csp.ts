/**
 * Content Security Policy. foliate-js renders books in same-origin iframes,
 * so this is what stops scripts inside an EPUB from running: only the app's
 * own files may run scripts ('self'); inline and blob: scripts are blocked.
 * Book iframes are blob: documents, which inherit this policy.
 *
 * Used as a <meta> tag in the web build (vite.config.ts) and as the window
 * policy of the desktop app (apps/desktop/src-tauri/tauri.conf.json — keep
 * them in sync, except frame-src: the desktop app never frames web pages).
 */
export const CSP = [
  "default-src 'self'",
  // pdf.js may use WebAssembly for some image formats.
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' blob:",
  "img-src 'self' blob: data:",
  "font-src 'self' blob: data:",
  "media-src 'self' blob: data:",
  // Book pages are blob: frames. Web pages are for Search internet in the web
  // version (your SearXNG, shown in a sandboxed iframe). The desktop app shows
  // web pages in a separate browser view, not a frame.
  "frame-src 'self' blob: https: http:",
  // https: and http: are for servers you choose: the AI provider (e.g. a local
  // Ollama) and your sync server, which may be on your home network
  // (http://192.168.1.10:8080) or Tailscale. Book pages still can't run scripts.
  "connect-src 'self' blob: data: https: http:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join("; ");
