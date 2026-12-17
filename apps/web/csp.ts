/**
 * Content Security Policy. foliate-js renders books in same-origin iframes,
 * so this is what stops scripts inside an EPUB from running: only the app's
 * own files may run scripts ('self'); inline and blob: scripts are blocked.
 * Book iframes are blob: documents, which inherit this policy.
 *
 * Used as a <meta> tag in the web build (vite.config.ts) and as the window
 * policy of the desktop app (apps/desktop/src-tauri/tauri.conf.json — keep
 * them in sync).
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
  "frame-src 'self' blob:",
  // https: is for AI providers chosen by the user (milestone 6).
  "connect-src 'self' blob: data: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join("; ");
