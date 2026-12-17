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
}
