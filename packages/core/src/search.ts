// The search index: keyword search (BM25, via MiniSearch) and meaning-based
// search (embedding vectors, cosine similarity), merged with reciprocal rank
// fusion. It is derived from the vault and kept per device, never synced.

import MiniSearch from "minisearch";
import type { Chunk, ChunkKind } from "./chunk";

/** Turns texts into vectors. Implemented by the app (a local model) and by tests. */
export interface Embedder {
  /** Name of the model; the index is rebuilt when it changes. */
  readonly model: string;
  readonly dimensions: number;
  /** Results less similar than this (cosine) are not shown: unrelated text still scores above 0. */
  readonly minSimilarity?: number;
  /** One unit-length vector per text. Queries and passages may be embedded differently (e5 models). */
  embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]>;
}

export interface SearchOptions {
  /** Keep only the best chunk of each source (one result per note or book). */
  onePerSource?: boolean;
  /** Only these kinds. */
  kinds?: ChunkKind[];
  /** Only chunks of this document. */
  documentId?: string;
  /** Leave out these sources (e.g. the note you are linking from) or chunk ids. */
  excludeSources?: string[];
  limit?: number;
  offset?: number;
}

export interface SearchHit {
  chunk: Chunk;
  score: number;
  /** Which searches found it. */
  matchedBy: ("keyword" | "meaning")[];
}

/** Folds case and Vietnamese/Latin accents, so "ban do" finds "bản đồ". */
export function foldTerm(term: string): string {
  return term
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

const RRF_K = 60;
const CANDIDATES = 200;

interface Source {
  /** Changes when the source changes (size and time of its file). */
  version: string;
  chunkIds: string[];
}

export interface IndexSnapshot {
  version: 1;
  model: string | null;
  sources: Record<string, Source>;
  chunks: Chunk[];
  /** chunk id → vector, for chunks that have been embedded. */
  vectors: Record<string, Float32Array>;
}

export class SearchIndex {
  private mini = SearchIndex.newMini();
  private chunks = new Map<string, Chunk>();
  private vectors = new Map<string, Float32Array>();
  private sources = new Map<string, Source>();
  /** Model the stored vectors came from. */
  model: string | null = null;

  private static newMini() {
    return new MiniSearch<Chunk>({
      fields: ["title", "section", "text"],
      storeFields: [],
      processTerm: (t) => foldTerm(t) || null,
      searchOptions: { boost: { title: 2, section: 1.5 }, prefix: (t) => t.length > 3, fuzzy: (t) => (t.length > 5 ? 0.15 : false) },
    });
  }

  get size(): number {
    return this.chunks.size;
  }

  sourceVersion(sourceId: string): string | undefined {
    return this.sources.get(sourceId)?.version;
  }

  sourceIds(): string[] {
    return [...this.sources.keys()];
  }

  /** Replaces everything indexed for a source. */
  setSource(sourceId: string, version: string, chunks: Chunk[]): void {
    this.removeSource(sourceId);
    for (const c of chunks) {
      this.chunks.set(c.id, c);
      this.mini.add(c);
    }
    this.sources.set(sourceId, { version, chunkIds: chunks.map((c) => c.id) });
  }

  removeSource(sourceId: string): void {
    const src = this.sources.get(sourceId);
    if (!src) return;
    for (const id of src.chunkIds) {
      const c = this.chunks.get(id);
      if (c) this.mini.discard(id);
      this.chunks.delete(id);
      this.vectors.delete(id);
    }
    this.sources.delete(sourceId);
  }

  /** Chunks still waiting for a vector. */
  unembedded(): Chunk[] {
    return [...this.chunks.values()].filter((c) => !this.vectors.has(c.id));
  }

  setVector(chunkId: string, v: Float32Array): void {
    if (this.chunks.has(chunkId)) this.vectors.set(chunkId, v);
  }

  /** Drops all vectors, e.g. when the embedding model changes. */
  clearVectors(model: string | null): void {
    this.vectors.clear();
    this.model = model;
  }

  get embeddedCount(): number {
    return this.vectors.size;
  }

  getChunk(id: string): Chunk | undefined {
    return this.chunks.get(id);
  }

  chunksOf(sourceId: string): Chunk[] {
    return (this.sources.get(sourceId)?.chunkIds ?? []).map((id) => this.chunks.get(id)).filter((c): c is Chunk => !!c);
  }

  private matches(c: Chunk, o: SearchOptions): boolean {
    if (o.kinds && !o.kinds.includes(c.kind)) return false;
    if (o.documentId && c.documentId !== o.documentId) return false;
    if (o.excludeSources && (o.excludeSources.includes(c.sourceId) || o.excludeSources.includes(c.id))) return false;
    return true;
  }

  keyword(query: string, o: SearchOptions = {}): { id: string; score: number }[] {
    if (!query.trim()) return [];
    return this.mini
      .search(query, { filter: (r) => this.matches(this.chunks.get(r.id as string) as Chunk, o) })
      .slice(0, CANDIDATES)
      .map((r) => ({ id: r.id as string, score: r.score }));
  }

  semantic(vector: Float32Array, o: SearchOptions = {}, minSimilarity = -1): { id: string; score: number }[] {
    const out: { id: string; score: number }[] = [];
    for (const [id, v] of this.vectors) {
      const c = this.chunks.get(id);
      if (!c || !this.matches(c, o)) continue;
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += (v[i] as number) * (vector[i] as number);
      if (dot >= minSimilarity) out.push({ id, score: dot });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, CANDIDATES);
  }

  /**
   * Hybrid search: keyword and meaning results merged by reciprocal rank
   * fusion (each list adds 1 / (60 + rank)). Without a query vector it is
   * keyword search alone.
   */
  search(query: string, vector: Float32Array | null, o: SearchOptions = {}, minSimilarity = -1): SearchHit[] {
    const fused = new Map<string, SearchHit>();
    const add = (list: { id: string }[], by: "keyword" | "meaning") => {
      list.forEach(({ id }, rank) => {
        const chunk = this.chunks.get(id);
        if (!chunk) return;
        const hit = fused.get(id) ?? { chunk, score: 0, matchedBy: [] };
        hit.score += 1 / (RRF_K + rank + 1);
        hit.matchedBy.push(by);
        fused.set(id, hit);
      });
    };
    add(this.keyword(query, o), "keyword");
    if (vector) add(this.semantic(vector, o, minSimilarity), "meaning");
    let sorted = [...fused.values()].sort((a, b) => b.score - a.score);
    if (o.onePerSource) {
      const seen = new Set<string>();
      sorted = sorted.filter((h) => !seen.has(h.chunk.sourceId) && !!seen.add(h.chunk.sourceId));
    }
    const offset = o.offset ?? 0;
    return sorted.slice(offset, offset + (o.limit ?? 20));
  }

  toSnapshot(): IndexSnapshot {
    return {
      version: 1,
      model: this.model,
      sources: Object.fromEntries(this.sources),
      chunks: [...this.chunks.values()],
      vectors: Object.fromEntries(this.vectors),
    };
  }

  static fromSnapshot(s: IndexSnapshot): SearchIndex {
    const index = new SearchIndex();
    if (s.version !== 1) return index;
    index.model = s.model;
    for (const c of s.chunks) {
      index.chunks.set(c.id, c);
    }
    index.mini.addAll(s.chunks);
    for (const [id, src] of Object.entries(s.sources)) index.sources.set(id, src);
    for (const [id, v] of Object.entries(s.vectors)) if (index.chunks.has(id)) index.vectors.set(id, v);
    return index;
  }
}
