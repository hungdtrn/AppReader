import type { DirEntry, FileStat, VaultFS } from "./fs";
import { basename, dirname, normalizePath } from "./paths";

/** In-memory VaultFS, for tests and demos. */
export class MemoryFS implements VaultFS {
  private files = new Map<string, Uint8Array>();
  private dirs = new Set<string>([""]);
  private mtimes = new Map<string, number>();
  private clock = 1;

  constructor(readonly name = "memory") {}

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readBinary(path));
  }

  async writeText(path: string, data: string): Promise<void> {
    await this.writeBinary(path, new TextEncoder().encode(data));
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const data = this.files.get(normalizePath(path));
    if (!data) throw new Error(`File not found: ${path}`);
    return data;
  }

  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    const p = normalizePath(path);
    if (!this.dirs.has(dirname(p))) throw new Error(`Directory not found: ${dirname(p)}`);
    this.files.set(p, data.slice());
    this.mtimes.set(p, this.clock++);
  }

  async list(dir: string): Promise<DirEntry[]> {
    const d = normalizePath(dir);
    if (!this.dirs.has(d)) return [];
    const out: DirEntry[] = [];
    for (const f of this.files.keys()) if (dirname(f) === d) out.push({ name: basename(f), kind: "file" });
    for (const sub of this.dirs) if (sub !== d && sub !== "" && dirname(sub) === d) out.push({ name: basename(sub), kind: "directory" });
    return out;
  }

  async exists(path: string): Promise<boolean> {
    const p = normalizePath(path);
    return this.files.has(p) || this.dirs.has(p);
  }

  async mkdir(path: string): Promise<void> {
    let p = normalizePath(path);
    while (p && !this.dirs.has(p)) {
      if (this.files.has(p)) throw new Error(`Not a directory: ${p}`);
      this.dirs.add(p);
      p = dirname(p);
    }
  }

  async stat(path: string): Promise<FileStat> {
    const p = normalizePath(path);
    const data = this.files.get(p);
    if (!data) throw new Error(`File not found: ${path}`);
    return { size: data.length, mtime: this.mtimes.get(p) ?? 0 };
  }

  async remove(path: string): Promise<void> {
    const p = normalizePath(path);
    this.files.delete(p);
    for (const f of [...this.files.keys()]) if (f.startsWith(`${p}/`)) this.files.delete(f);
    for (const d of [...this.dirs]) if (d === p || d.startsWith(`${p}/`)) this.dirs.delete(d);
  }
}
