// Network requests to the user's own servers (sync server, AI servers on the
// home network). In the phone app they're sent by the app itself, not by
// Android's web view, and a server on the home network needs Android's
// "Nearby devices" (local network) permission on phones that enforce it:
// without it, requests to 192.168.x.x and the like fail although the
// internet works. When such a request fails, the app asks for the
// permission (Android's own prompt) and tries once more.
// The desktop app and the browser version use fetch as usual.

import { isMobileApp } from "./platform";

interface AndroidBridge {
  localNetworkStatus(): "granted" | "denied" | "asking";
  requestLocalNetwork(): void;
}

let native: typeof fetch | null = null;
const bridge = () => (globalThis as { AppReaderAndroid?: AndroidBridge }).AppReaderAndroid;

/** 192.168.x.x, 10.x.x.x, 172.16-31.x.x, 169.254.x.x, *.local, fc00::/7, fe80::/10. */
export function isLocalNetworkHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h.endsWith(".local")) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
}

export class LocalNetworkDenied extends Error {
  constructor() {
    super('AppReader isn\'t allowed to reach devices on your home network. Allow "Nearby devices" for AppReader in Android\'s settings (Apps → AppReader → Permissions), then try again.');
  }
}

let askedThisRun = false;

/**
 * Asks for the permission if it isn't granted (once per app start: syncing in
 * the background must not keep prompting). Resolves true if granted.
 */
export async function ensureLocalNetwork(): Promise<boolean> {
  const b = bridge();
  if (!b) return true;
  if (b.localNetworkStatus() === "granted") return true;
  if (askedThisRun) return false;
  askedThisRun = true;
  b.requestLocalNetwork();
  // Android's prompt is up until the person answers.
  const end = Date.now() + 120_000;
  await new Promise((r) => setTimeout(r, 300));
  while (b.localNetworkStatus() === "asking" && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
  return b.localNetworkStatus() === "granted";
}

/** Adds to the sync log (sync-service.ts), if there is one. */
const note = (event: string) => {
  const log = (globalThis as { appreaderSyncLog?: string[] }).appreaderSyncLog;
  if (log) log.push(`${new Date().toTimeString().slice(0, 8)} net: ${event}`);
};

const hostOf = (input: RequestInfo | URL) => {
  try {
    return new URL(input instanceof Request ? input.url : String(input)).hostname;
  } catch {
    return "";
  }
};

export const netFetch: typeof fetch = async (input, init) => {
  if (!isMobileApp) return fetch(input, init);
  native ??= (await import("@tauri-apps/plugin-http")).fetch as typeof fetch;
  const local = isLocalNetworkHost(hostOf(input));
  // A blocked connection to the local network can just hang: give up after 10 s.
  const send = () => native!(input, local ? ({ ...init, connectTimeout: 10_000 } as RequestInit) : init);
  try {
    return await send();
  } catch (e) {
    if (!local || init?.signal?.aborted || !bridge() || bridge()!.localNetworkStatus() === "granted") throw e;
    note(`failed without the local network permission (${e instanceof Error ? e.message : String(e)}); asking`);
    const ok = await ensureLocalNetwork();
    note(`permission ${ok ? "granted" : "not granted"}`);
    if (!ok) throw new LocalNetworkDenied();
    return send();
  }
};
