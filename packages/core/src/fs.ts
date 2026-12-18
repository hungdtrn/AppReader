/**
 * Storage adapter for a vault. Every path is relative to the vault root and
 * uses "/" as separator, whatever the platform.
 *
 * Implementations: browser folder / OPFS (apps/web), Tauri native fs
 * (apps/web, desktop mode), in-memory (tests).
 */
export interface DirEntry {
  name: string;
  kind: "file" | "directory";
}

/** Size and last-modified time of a file, used to tell whether it changed. */
export interface FileStat {
  size: number;
  /** Milliseconds since the epoch (0 if unknown). */
  mtime: number;
}

export interface VaultFS {
  /** Human-readable name of the vault (folder name). */
  readonly name: string;
  readText(path: string): Promise<string>;
  writeText(path: string, data: string): Promise<void>;
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  /** Lists a directory. Returns [] if it does not exist. */
  list(dir: string): Promise<DirEntry[]>;
  exists(path: string): Promise<boolean>;
  /** Creates a directory and any missing parents. No error if it exists. */
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  stat(path: string): Promise<FileStat>;
}

/**
 * Wraps a VaultFS and reports every change made through it (writes,
 * deletions) to listeners: lets sync notice the app's own edits at once.
 * Paths under `.appreader/` (per-device data) aren't reported.
 */
export class ObservedFS implements VaultFS {
  private listeners = new Set<(path: string) => void>();

  constructor(readonly inner: VaultFS) {}

  get name(): string {
    return this.inner.name;
  }

  onChange(fn: (path: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(path: string) {
    if (path === ".appreader" || path.startsWith(".appreader/")) return;
    for (const fn of this.listeners) fn(path);
  }

  readText(path: string) {
    return this.inner.readText(path);
  }
  readBinary(path: string) {
    return this.inner.readBinary(path);
  }
  list(dir: string) {
    return this.inner.list(dir);
  }
  exists(path: string) {
    return this.inner.exists(path);
  }
  stat(path: string) {
    return this.inner.stat(path);
  }
  mkdir(path: string) {
    return this.inner.mkdir(path);
  }
  async writeText(path: string, data: string) {
    await this.inner.writeText(path, data);
    this.emit(path);
  }
  async writeBinary(path: string, data: Uint8Array) {
    await this.inner.writeBinary(path, data);
    this.emit(path);
  }
  async remove(path: string) {
    await this.inner.remove(path);
    this.emit(path);
  }
}
