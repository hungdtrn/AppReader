// Newer JavaScript built-ins that the reader (foliate-js, pdf.js) uses, for
// web views that don't have them yet: Android's System WebView on phones that
// haven't updated it, and older desktop web views. Each is only added when
// missing. Loaded first by index.html, and by the pdf.js worker
// (foliate-js/vendor/pdfjs/pdf.worker.compat.mjs). Written to work both as a
// classic script and as a module.

(() => {
  const define = (target, name, value) => {
    if (!(name in target)) Object.defineProperty(target, name, { value, writable: true, configurable: true });
  };

  // Chrome 117
  define(Object, "groupBy", (items, key) => {
    const out = Object.create(null);
    let i = 0;
    for (const item of items) {
      const k = key(item, i++);
      (out[k] ??= []).push(item);
    }
    return out;
  });
  define(Map, "groupBy", (items, key) => {
    const out = new Map();
    let i = 0;
    for (const item of items) {
      const k = key(item, i++);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(item);
    }
    return out;
  });

  // Chrome 119
  define(Promise, "withResolvers", function () {
    let resolve, reject;
    const promise = new this((a, b) => {
      resolve = a;
      reject = b;
    });
    return { promise, resolve, reject };
  });

  // Chrome 120 / 126
  define(URL, "canParse", (url, base) => {
    try {
      new URL(url, base);
      return true;
    } catch {
      return false;
    }
  });
  define(URL, "parse", (url, base) => {
    try {
      return new URL(url, base);
    } catch {
      return null;
    }
  });

  // Upsert proposal (very recent engines)
  for (const C of [Map, WeakMap]) {
    define(C.prototype, "getOrInsert", function (key, value) {
      if (!this.has(key)) this.set(key, value);
      return this.get(key);
    });
    define(C.prototype, "getOrInsertComputed", function (key, make) {
      if (!this.has(key)) this.set(key, make(key));
      return this.get(key);
    });
  }

  // Uint8Array base64 (Chrome 140)
  define(Uint8Array, "fromBase64", (text) => {
    const bin = atob(String(text).replace(/[\s]/g, "").replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  });
  define(Uint8Array.prototype, "toBase64", function () {
    let bin = "";
    for (let i = 0; i < this.length; i += 0x8000) bin += String.fromCharCode(...this.subarray(i, i + 0x8000));
    return btoa(bin);
  });
  define(Uint8Array.prototype, "toHex", function () {
    return Array.from(this, (b) => b.toString(16).padStart(2, "0")).join("");
  });

  // Chrome 97
  define(Array.prototype, "findLast", function (fn, self) {
    for (let i = this.length - 1; i >= 0; i--) if (fn.call(self, this[i], i, this)) return this[i];
    return undefined;
  });
  define(Array.prototype, "findLastIndex", function (fn, self) {
    for (let i = this.length - 1; i >= 0; i--) if (fn.call(self, this[i], i, this)) return i;
    return -1;
  });
})();
