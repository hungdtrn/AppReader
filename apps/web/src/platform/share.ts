// Links shared to AppReader from other phone apps (Android's Share menu).
// The Android app keeps what was shared until the page takes it
// (scripts/android/patch_share.py), and fires "appreader-share" when more
// arrives while the app is open.

interface ShareBridge {
  /** What was shared since the last call ("" for nothing), and forgets it. */
  takeShared(): string;
}

/** The first web address in shared text ("Title https://…" from many apps). */
export function firstUrl(text: string): string | null {
  const m = /\bhttps?:\/\/[^\s<>"']+/i.exec(text);
  return m ? m[0].replace(/[).,;:!?»”’]+$/, "") : null;
}

/** Calls `onShare` with each shared text (now, and whenever more is shared). */
export function onShared(onShare: (text: string) => void): () => void {
  const pull = () => {
    const bridge = (window as unknown as { AppReaderShare?: ShareBridge }).AppReaderShare;
    // Everything waiting (several may be shared before the app looks).
    for (let text = bridge?.takeShared() ?? ""; text; text = bridge?.takeShared() ?? "") onShare(text);
  };
  pull();
  window.addEventListener("appreader-share", pull);
  return () => window.removeEventListener("appreader-share", pull);
}
