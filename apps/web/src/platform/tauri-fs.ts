import { type DirEntry, type FileStat, normalizePath, type VaultFS } from "@appreader/core";
import * as fs from "@tauri-apps/plugin-fs";

/** VaultFS over the native file system, inside the Tauri desktop app. */
export class TauriFS implements VaultFS {
  private readonly sep: string;
  readonly name: string;

  /** @param root absolute path of the vault folder */
  constructor(
    private readonly root: string,
    name?: string,
  ) {
    this.sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
    this.name = name ?? root.split(/[\\/]/).filter(Boolean).pop() ?? root;
  }

  private abs(path: string): string {
    const rel = normalizePath(path);
    const base = this.root.replace(/[\\/]+$/, "");
    return rel ? `${base}${this.sep}${rel.split("/").join(this.sep)}` : base;
  }

  readText(path: string): Promise<string> {
    return fs.readTextFile(this.abs(path));
  }

  writeText(path: string, data: string): Promise<void> {
    return fs.writeTextFile(this.abs(path), data);
  }

  readBinary(path: string): Promise<Uint8Array> {
    return fs.readFile(this.abs(path));
  }

  writeBinary(path: string, data: Uint8Array): Promise<void> {
    return fs.writeFile(this.abs(path), data);
  }

  async list(dir: string): Promise<DirEntry[]> {
    if (!(await fs.exists(this.abs(dir)))) return [];
    const entries = await fs.readDir(this.abs(dir));
    return entries.map((e) => ({ name: e.name, kind: e.isDirectory ? "directory" : "file" }));
  }

  exists(path: string): Promise<boolean> {
    return fs.exists(this.abs(path));
  }

  mkdir(path: string): Promise<void> {
    return fs.mkdir(this.abs(path), { recursive: true });
  }

  async stat(path: string): Promise<FileStat> {
    const info = await fs.stat(this.abs(path));
    return { size: info.size, mtime: info.mtime ? new Date(info.mtime).getTime() : 0 };
  }

  remove(path: string): Promise<void> {
    return fs.remove(this.abs(path), { recursive: true });
  }
}
