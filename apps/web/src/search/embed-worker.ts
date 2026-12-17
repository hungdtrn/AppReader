/// <reference lib="webworker" />
// Runs the embedding model off the main thread, so reading stays smooth.
// The model is downloaded once (from huggingface.co) and kept on this device.

import { env, type FeatureExtractionPipeline, pipeline } from "@huggingface/transformers";

export type EmbedRequest = { id: number; type: "embed"; texts: string[]; kind: "query" | "passage" };
export type EmbedResponse =
  | { id: number; type: "result"; vectors: Float32Array[] }
  | { id: number; type: "error"; message: string }
  | { type: "progress"; file: string; loaded: number; total: number }
  | { type: "ready" };

export const MODEL = "Xenova/multilingual-e5-small";

// Model files go in IndexedDB rather than the Cache API, which some desktop
// webviews don't keep between launches.
const DB = "appreader-models";
function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const keyOf = (r: RequestInfo | URL) => (typeof r === "string" ? r : r instanceof URL ? r.href : r.url);
const modelCache = {
  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const db = await openDB();
    const blob = await new Promise<Blob | undefined>((resolve, reject) => {
      const req = db.transaction("files").objectStore("files").get(keyOf(request));
      req.onsuccess = () => resolve(req.result as Blob | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return blob ? new Response(blob) : undefined;
  },
  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const blob = await response.blob();
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put(blob, keyOf(request));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  },
};

env.allowLocalModels = false;
env.useBrowserCache = false;
env.useCustomCache = true;
env.customCache = modelCache;
const onnx = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } };
if (onnx.wasm) {
  const base = new URL("../ort/", self.location.href.includes("/assets/") ? self.location.href : `${self.location.origin}/assets/`).href;
  onnx.wasm.wasmPaths = { mjs: `${base}ort-wasm-simd-threaded.mjs`, wasm: `${base}ort-wasm-simd-threaded.wasm` };
  onnx.wasm.numThreads = 1;
}
// Load the runtime from the app's own files, not as a blob (the CSP allows scripts only from the app).
(env as { useWasmCache?: boolean }).useWasmCache = false;

let extractor: Promise<FeatureExtractionPipeline> | null = null;
function load(): Promise<FeatureExtractionPipeline> {
  extractor ??= pipeline("feature-extraction", MODEL, {
    dtype: "q8",
    device: "wasm",
    progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status === "progress" && p.file) {
        post({ type: "progress", file: p.file, loaded: p.loaded ?? 0, total: p.total ?? 0 });
      }
    },
  }).then((x) => {
    post({ type: "ready" });
    return x as FeatureExtractionPipeline;
  });
  extractor.catch(() => {
    extractor = null; // try again next time
  });
  return extractor;
}

function post(msg: EmbedResponse, transfer: Transferable[] = []) {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);
}

self.onmessage = async (e: MessageEvent<EmbedRequest>) => {
  const { id, texts, kind } = e.data;
  try {
    const model = await load();
    // e5 models expect these prefixes.
    const input = texts.map((t) => `${kind}: ${t}`);
    const out = await model(input, { pooling: "mean", normalize: true });
    const [n, dims] = out.dims as [number, number];
    const data = out.data as Float32Array;
    const vectors = Array.from({ length: n }, (_, i) => data.slice(i * dims, (i + 1) * dims));
    post({ id, type: "result", vectors }, vectors.map((v) => v.buffer));
  } catch (err) {
    post({ id, type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
