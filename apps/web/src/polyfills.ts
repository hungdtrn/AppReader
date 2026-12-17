// Small fallbacks for older browser engines. The desktop app on Linux uses the
// system's WebKitGTK, which on e.g. Ubuntu 22.04 is too old for some features
// pdf.js relies on.

// `for await (const chunk of readableStream)`: used by pdf.js to read a page's text.
const RS = globalThis.ReadableStream?.prototype as (ReadableStream & { [Symbol.asyncIterator]?: unknown }) | undefined;
if (RS && !RS[Symbol.asyncIterator]) {
  Object.defineProperty(RS, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: async function* (this: ReadableStream) {
      const reader = this.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  });
}

export {};
