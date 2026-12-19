# Vendored foliate-js

Copied from https://github.com/johnfactotum/foliate-js at commit
`78914aef4466eb960965702401634c2cb348e9b1` (2026-05-01). MIT licence (see LICENSE).

foliate-js recommends including it as a copy rather than an npm package
(it has no releases and its API may change). It is served as static files
so its relative imports (`vendor/pdfjs/...`) work unchanged, and loaded with
a runtime `import()` from `apps/web/src/reader/foliate.ts`.

Only the library modules are copied (not its demo reader, tests or OPDS/dictionary
helpers). Source maps for pdf.js were removed. Do not edit these files; to update,
copy a newer commit and note it here.

## Local patches

- `paginator.js`, `View.render`: return when the section's document is gone.
  A ResizeObserver callback can fire after a book is closed or another opens,
  and `columnize` then threw "Cannot read properties of null (reading
  'documentElement')". Re-apply this when updating.
- `fixed-layout.js`, `transform`: same race for PDFs and other fixed-layout
  books. A resize after the book closed called `onZoom` with no document, and
  `pdf.js` `render` threw "Cannot read properties of null (reading
  'documentElement')". Re-apply this when updating.
- `pdf.js`: the worker is `vendor/pdfjs/pdf.worker.compat.mjs`, which loads
  `/polyfills.js` before `pdf.worker.mjs`, so PDFs open in older web views
  (Android System WebView) that lack `Promise.withResolvers`, `URL.parse` and
  similar. The page itself loads `/polyfills.js` from `index.html` (foliate's
  EPUB code uses `Object.groupBy`). Re-apply this when updating.
- `paginator.js`, `Paginator.render`, `View.render` and
  `setStylesImportant`: also return when the section's page has no `<body>`
  yet. A resize (the phone layout settling as a book opens) can arrive while
  a section is still loading; its own load lays the page out. It threw
  "Failed to execute 'createTreeWalker'…", "Cannot destructure property 'style' of 'el' as it is
  null" or "Cannot read properties of null (reading 'querySelectorAll')"
  (seen when opening a saved web page on a phone screen). Re-apply this when
  updating.
- `paginator.js`, `Paginator.destroy`: `this.#view?.destroy()`. Closing a
  book before its first section has loaded (no view yet) threw "Cannot read
  properties of undefined (reading 'destroy')", which blanked the app when
  going back to Notes right after opening a highlight. Re-apply this when
  updating.
