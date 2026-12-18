// Which vault paths sync, and how they are written on the wire. Shared by the
// sync server and every device, so they agree on names on every platform.

/** Longest path accepted, in UTF-8 bytes. */
export const MAX_PATH_BYTES = 1024;

/** Characters Windows can't have in a name, and control characters. */
const BAD_CHARS = /[<>:"|?*\\\u0000-\u001f\u007f]/;

/** Temporary files of editors and browsers (e.g. Chrome's "*.crswap"). */
const TEMP_FILE = /(\.crswap|\.tmp|\.swp|~)$/i;

/**
 * The form a path is stored and compared in: Unicode NFC (macOS writes some
 * accented letters as two characters; E17), "/" separators.
 */
export function normalizeSyncPath(path: string): string {
  return path.normalize("NFC");
}

/**
 * Why a path can't sync, or null if it can. Paths are relative to the vault
 * root, "/"-separated and already normalised.
 */
export function syncPathProblem(path: string): string | null {
  if (!path) return "empty path";
  if (path !== normalizeSyncPath(path)) return "not in Unicode NFC form";
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) return "path too long";
  if (path.startsWith("/")) return "absolute path";
  for (const segment of path.split("/")) {
    if (!segment) return "empty name in path";
    if (segment === "." || segment === "..") return "relative path segment";
    if (segment.startsWith(".")) return "hidden file or folder (not synced)";
    if (BAD_CHARS.test(segment)) return "character not allowed in a name";
    if (/[ .]$/.test(segment)) return "name ends with a space or dot";
  }
  if (TEMP_FILE.test(path)) return "temporary file (not synced)";
  return null;
}

export function isSyncablePath(path: string): boolean {
  return syncPathProblem(path) === null;
}

/** Key for "same name on a case-insensitive disk" (E16). */
export function caseKey(path: string): string {
  return path.toLowerCase();
}

/** URL path for a vault path: each segment encoded. */
export function encodeSyncPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function decodeSyncPath(encoded: string): string {
  return normalizeSyncPath(encoded.split("/").map(decodeURIComponent).join("/"));
}

/** SHA-256 of some bytes, as lowercase hex (Web Crypto: browsers, Node, Tauri). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
