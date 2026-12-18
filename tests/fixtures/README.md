# Test books

Small books used by the end-to-end tests (`apps/web/e2e`, `apps/desktop/e2e`).

- `maps-book.epub`: EPUB 3, title "Maps and Territories", author "A. Test Author",
  a cover image, three chapters (the third in Vietnamese). Made by `make_epub.py`.
- `scripted.epub`: the same book titled "Scripted Book", with a `<script>` in
  chapter 1 that tries to change the app's window. The app must block it.
- `systems.pdf`: a 3-page A5 PDF titled "Thinking Test PDF".
- `maps-book-revised.epub`: a "second edition" of `maps-book.epub` with an extra
  paragraph at the start of each chapter (`make_epub.py --revised`), so stored
  highlight positions go stale and the app must find the quotes again.
- `notes-book.epub`: "Notes and Links": an endnote (`epub:type="noteref"` to
  `notes.xhtml`), a plain superscript footnote to an `<aside>`, a link to
  chapter 2 and a web link. Made by `make_notes_epub.py`.
