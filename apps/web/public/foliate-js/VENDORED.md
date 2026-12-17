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
