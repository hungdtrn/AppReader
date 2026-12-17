/** Joins vault-relative path segments with "/", dropping empty and "." parts. */
export function joinPath(...parts: string[]): string {
  return normalizePath(parts.join("/"));
}

/** Normalises a vault-relative path: "/" separators, no leading/trailing "/", no "." or "..". */
export function normalizePath(path: string): string {
  const out: string[] = [];
  for (const seg of path.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) throw new Error(`Path escapes the vault: ${path}`);
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

export function basename(path: string): string {
  const parts = normalizePath(path).split("/");
  return parts[parts.length - 1] ?? "";
}

export function dirname(path: string): string {
  const parts = normalizePath(path).split("/");
  parts.pop();
  return parts.join("/");
}

/** Lower-case extension without the dot ("" if none). */
export function extname(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Turns a title into a safe file name, keeping Unicode letters (so Vietnamese
 * titles stay readable) and removing characters that are invalid on Windows,
 * macOS or Linux.
 */
export function safeFileName(title: string, maxLength = 80): string {
  const cleaned = title
    .normalize("NFC")
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  const cut = cleaned.slice(0, maxLength).trim();
  return cut || "Untitled";
}
