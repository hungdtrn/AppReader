// Network requests to the user's own servers (sync server, AI servers on the
// home network). In the phone app they're sent by the app itself, not by
// Android's web view: the web view can refuse requests to devices on the
// local network (and plain http), even when the phone's browser reaches the
// same address. The desktop app and the browser version use fetch as usual.

import { isMobileApp } from "./platform";

let native: typeof fetch | null = null;

export const netFetch: typeof fetch = async (input, init) => {
  if (!isMobileApp) return fetch(input, init);
  native ??= (await import("@tauri-apps/plugin-http")).fetch as typeof fetch;
  return native(input, init);
};
