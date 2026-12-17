// Sets up search for an open vault: the indexer, the embedding model (in a
// worker) and where the index is kept on this device (IndexedDB).

import { type Embedder, HashEmbedder, type IndexSnapshot, Indexer, type IndexStore, type Vault } from "@appreader/core";
import { readBookBlocks } from "./book-text";
import type { EmbedRequest, EmbedResponse } from "./embed-worker";

const MODEL = "Xenova/multilingual-e5-small";

/** Which embedder to use: "e5" (default), "hash" (tests), or "off" (keyword search only). */
export const EMBEDDER_KEY = "appreader.embedder";

export interface ModelProgress {
  loaded: number;
  total: number;
  ready: boolean;
}

/** The multilingual e5 model, run in a worker. */
class WorkerEmbedder implements Embedder {
  readonly model = MODEL;
  readonly dimensions = 384;
  // e5 scores unrelated text around 0.7–0.8, so lower matches are noise.
  readonly minSimilarity = 0.8;
  private worker: Worker | null = null;
  private next = 1;
  private pending = new Map<number, { resolve: (v: Float32Array[]) => void; reject: (e: Error) => void }>();
  private files = new Map<string, { loaded: number; total: number }>();
  progress: ModelProgress = { loaded: 0, total: 0, ready: false };
  onProgress: ((p: ModelProgress) => void) | null = null;

  private start(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("./embed-worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<EmbedResponse>) => {
      const msg = e.data;
      if (msg.type === "progress") {
        this.files.set(msg.file, { loaded: msg.loaded, total: msg.total });
        let loaded = 0;
        let total = 0;
        for (const f of this.files.values()) {
          loaded += f.loaded;
          total += f.total;
        }
        this.progress = { loaded, total, ready: false };
        this.onProgress?.(this.progress);
      } else if (msg.type === "ready") {
        this.progress = { ...this.progress, ready: true };
        this.onProgress?.(this.progress);
      } else {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.type === "result") p?.resolve(msg.vectors);
        else p?.reject(new Error(msg.message));
      }
    };
    w.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || "Model worker failed"));
      this.pending.clear();
      this.worker = null;
    };
    this.worker = w;
    return w;
  }

  embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.start().postMessage({ id, type: "embed", texts, kind } satisfies EmbedRequest);
    });
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
  }
}

function idbStore(vaultId: string): IndexStore {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("appreader-index", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("snapshots");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return {
    async load() {
      const db = await open();
      try {
        return await new Promise<IndexSnapshot | null>((resolve, reject) => {
          const req = db.transaction("snapshots").objectStore("snapshots").get(vaultId);
          req.onsuccess = () => resolve((req.result as IndexSnapshot | undefined) ?? null);
          req.onerror = () => reject(req.error);
        });
      } finally {
        db.close();
      }
    },
    async save(snapshot) {
      const db = await open();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction("snapshots", "readwrite");
          tx.objectStore("snapshots").put(snapshot, vaultId);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    },
  };
}

export interface SearchService {
  indexer: Indexer;
  embedder: Embedder | null;
  /** Download / load progress of the model (null when not using the model). */
  model: WorkerEmbedder | null;
  dispose(): void;
}

export function createSearchService(vault: Vault): SearchService {
  const choice = localStorage.getItem(EMBEDDER_KEY) ?? "e5";
  const model = choice === "e5" && typeof Worker !== "undefined" ? new WorkerEmbedder() : null;
  const embedder: Embedder | null = model ?? (choice === "hash" ? new HashEmbedder() : null);
  const indexer = new Indexer(vault, (doc) => readBookBlocks(vault, doc), embedder, idbStore(vault.id));
  void indexer.start();
  const onFocus = () => void indexer.refresh();
  window.addEventListener("focus", onFocus);
  return {
    indexer,
    embedder,
    model,
    dispose() {
      indexer.stop();
      model?.dispose();
      window.removeEventListener("focus", onFocus);
    },
  };
}
