import { type DirEntry, type FileStat, normalizePath, type VaultFS } from "@appreader/core";

/**
 * VaultFS over a browser FileSystemDirectoryHandle. Works for:
 * - a real folder picked with showDirectoryPicker() (Chrome/Edge desktop)
 * - the browser's private storage, OPFS (navigator.storage.getDirectory())
 */
export class BrowserFS implements VaultFS {
  constructor(
    private readonly root: FileSystemDirectoryHandle,
    readonly name: string = root.name || "Browser storage",
  ) {}

  async readText(path: string): Promise<string> {
    return this.read(path, (f) => f.text());
  }

  async writeText(path: string, data: string): Promise<void> {
    await this.write(path, data);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.read(path, (f) => f.arrayBuffer()));
  }

  /**
   * A File from the browser is a snapshot: if the file is saved again (by this
   * app or another one) before it has been read, reading it throws
   * NotReadableError. Take a fresh snapshot and try again.
   */
  private async read<T>(path: string, how: (f: File) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await how(await this.file(path));
      } catch (e) {
        if (attempt >= 4 || (e as Error)?.name !== "NotReadableError") throw e;
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
      }
    }
  }

  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    await this.write(path, data);
  }

  async list(dir: string): Promise<DirEntry[]> {
    const handle = await this.dir(dir, false).catch(() => null);
    if (!handle) return [];
    // Listing can fail if an entry is removed meanwhile (e.g. a highlight undone): list again.
    for (let attempt = 0; ; attempt++) {
      try {
        const out: DirEntry[] = [];
        for await (const [name, entry] of handle.entries()) {
          out.push({ name, kind: entry.kind === "directory" ? "directory" : "file" });
        }
        return out;
      } catch (e) {
        if (attempt >= 3 || (e as Error)?.name !== "NotFoundError") throw e;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }

  async exists(path: string): Promise<boolean> {
    const { parent, name } = await this.split(path).catch(() => ({ parent: null, name: "" }));
    if (!parent) return normalizePath(path) === "";
    for (const get of [() => parent.getFileHandle(name), () => parent.getDirectoryHandle(name)]) {
      try {
        await get();
        return true;
      } catch {}
    }
    return false;
  }

  async mkdir(path: string): Promise<void> {
    await this.dir(path, true);
  }

  async stat(path: string): Promise<FileStat> {
    const file = await this.file(path);
    return { size: file.size, mtime: file.lastModified };
  }

  async remove(path: string): Promise<void> {
    const { parent, name } = await this.split(path);
    await parent.removeEntry(name, { recursive: true });
  }

  private async write(path: string, data: string | Uint8Array): Promise<void> {
    const { parent, name } = await this.split(path);
    const handle = await parent.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(typeof data === "string" ? data : new Blob([data as Uint8Array<ArrayBuffer>]));
    } finally {
      await writable.close();
    }
  }

  private async file(path: string): Promise<File> {
    const { parent, name } = await this.split(path);
    return (await parent.getFileHandle(name)).getFile();
  }

  private async dir(path: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    let handle = this.root;
    for (const seg of normalizePath(path).split("/").filter(Boolean)) {
      handle = await handle.getDirectoryHandle(seg, { create });
    }
    return handle;
  }

  private async split(path: string): Promise<{ parent: FileSystemDirectoryHandle; name: string }> {
    const segs = normalizePath(path).split("/");
    const name = segs.pop();
    if (!name) throw new Error("Empty path");
    return { parent: await this.dir(segs.join("/"), false), name };
  }
}
