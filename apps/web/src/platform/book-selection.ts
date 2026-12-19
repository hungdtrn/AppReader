// On Android, tells the app shell when text selected in a book should get
// AppReader's toolbar instead of Android's own Copy/Share/Select all menu
// (scripts/android/patch_local_network.py). Text boxes keep Android's menu,
// for pasting. Elsewhere this does nothing.

interface Bridge {
  setBookSelection?(on: boolean): void;
}

const bridge = () => (globalThis as { AppReaderAndroid?: Bridge }).AppReaderAndroid;

const editing = (el: Element | null) =>
  !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable));

/** Call while a book is open; returns the function that undoes it. */
export function appSelectionMenu(): () => void {
  const b = bridge();
  if (!b?.setBookSelection) return () => {};
  const update = () => b.setBookSelection!(!editing(document.activeElement));
  // focusout fires before the next element gets focus: look once it has.
  const later = () => setTimeout(update, 0);
  update();
  document.addEventListener("focusin", update);
  document.addEventListener("focusout", later);
  return () => {
    document.removeEventListener("focusin", update);
    document.removeEventListener("focusout", later);
    b.setBookSelection!(false);
  };
}
