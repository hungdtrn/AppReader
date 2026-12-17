import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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

// The ONNX runtime that runs the search model is shipped with the app (served
// at /ort/), rather than loaded from a CDN: the CSP allows scripts only from
// the app itself, and the app should work without third-party servers.
const ORT_FILES = ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"];
function onnxRuntime(): Plugin {
  const dist = dirname(createRequire(import.meta.url).resolve("onnxruntime-web"));
  return {
    name: "appreader-onnxruntime",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = req.url?.match(/^\/ort\/([^?]+)/)?.[1];
        if (!name || !ORT_FILES.includes(name)) return next();
        res.setHeader("Content-Type", name.endsWith(".wasm") ? "application/wasm" : "text/javascript");
        res.end(readFileSync(join(dist, name)));
      });
    },
    generateBundle(_options, bundle) {
      // Transformers.js also references the 26 MB "asyncify" runtime, which we
      // never load (the worker points ONNX Runtime at /ort/), so leave it out.
      for (const key of Object.keys(bundle)) if (/ort-wasm.*asyncify.*\.wasm$/.test(key)) delete bundle[key];
      for (const name of ORT_FILES) this.emitFile({ type: "asset", fileName: `ort/${name}`, source: readFileSync(join(dist, name)) });
    },
  };
}

// The same build is served in the browser and inside the Tauri desktop shell.
export default defineConfig({
  plugins: [react(), contentSecurityPolicy(), onnxRuntime()],
  worker: { format: "es" },
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  html: { cspNonce: DEV_NONCE },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "es2022", sourcemap: true },
});
