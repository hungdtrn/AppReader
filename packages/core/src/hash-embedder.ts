// A tiny stand-in for a real embedding model: words are hashed into a fixed
// number of buckets. Texts that share words get similar vectors. Used in tests,
// and by the app when the real model can't be loaded.

import type { Embedder } from "./search";
import { foldTerm } from "./search";

export class HashEmbedder implements Embedder {
  readonly model = "hash-256";
  readonly dimensions = 256;
  /** About one shared word. */
  readonly minSimilarity = 0.15;

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(this.dimensions);
      for (const word of foldTerm(t).split(/[^\p{L}\p{N}]+/u)) {
        if (word.length < 2) continue;
        let h = 2166136261;
        for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
        const k = (h >>> 0) % this.dimensions;
        v[k] = (v[k] as number) + 1;
      }
      let n = 0;
      for (const x of v) n += x * x;
      n = Math.sqrt(n) || 1;
      for (let i = 0; i < v.length; i++) v[i] = (v[i] as number) / n;
      return v;
    });
  }
}
