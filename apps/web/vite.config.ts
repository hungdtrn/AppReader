import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { CSP } from "./csp";

// Dev only: Vite tags its own inline scripts (React hot reload) with this
// nonce, so the dev server can use the same policy. Book scripts never have it.
const DEV_NONCE = "appreader-dev";

// Adds the CSP as a <meta> tag. In a desktop production build Tauri sets the
// CSP itself (adding hashes for its own scripts), so it is skipped there.
function contentSecurityPolicy(): Plugin {
  let dev = false;
  return {
    name: "appreader-csp",
    configResolved(config) {
      dev = config.command === "serve";
    },
    transformIndexHtml(html) {
      if (!dev && process.env.TAURI_ENV_PLATFORM) return html;
      const policy = dev
        ? CSP.replace("script-src 'self'", `script-src 'self' 'nonce-${DEV_NONCE}'`).replace("connect-src 'self'", "connect-src 'self' ws: http://localhost:*")
        : CSP;
      return html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
    },
  };
}

// The same build is served in the browser and inside the Tauri desktop shell.
export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  html: { cspNonce: DEV_NONCE },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "es2022", sourcemap: true },
});
