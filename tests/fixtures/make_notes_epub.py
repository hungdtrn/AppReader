# python3 make_notes_epub.py notes-book.epub
# A small EPUB 3 with footnotes, an endnote, an internal link and a web link,
# for the link and footnote popup tests.
import sys, zipfile
out = sys.argv[1]
OPS = 'xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"'
filler = "".join(f"<p>Filler paragraph {i} about rivers and roads.</p>" for i in range(1, 9))
ch1 = f'''<?xml version="1.0" encoding="utf-8"?><html {OPS}><head><title>Notes One</title></head><body>
<h1>Chapter 1: Notes</h1>
<p id="p-endnote">Rivers move slowly<a id="ref1" epub:type="noteref" href="notes.xhtml#n1">1</a> across the plain.</p>
<p id="p-footnote">Roads follow rivers<sup><a id="ref2" href="#n2">2</a></sup> in most valleys.</p>
<p id="p-internal">See <a id="to-ch2" href="ch2.xhtml#far">the far section</a> for more.</p>
<p id="p-web">Read <a id="web" href="https://example.org/maps">the map article</a> online.</p>
{filler}
<aside epub:type="footnote" id="n2"><p>Footnote two: valleys guide roads.</p></aside>
</body></html>'''
ch2 = f'''<?xml version="1.0" encoding="utf-8"?><html {OPS}><head><title>Notes Two</title></head><body>
<h1>Chapter 2: Far</h1>{filler}<p id="far">The far section is here.</p></body></html>'''
notes = f'''<?xml version="1.0" encoding="utf-8"?><html {OPS}><head><title>Notes</title></head><body>
<h1>Notes</h1><ol><li id="n1" epub:type="endnote"><p>Endnote one: slow rivers carve wide plains.</p></li></ol></body></html>'''
with zipfile.ZipFile(out, "w") as z:
    z.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
    z.writestr("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
    z.writestr("OEBPS/ch1.xhtml", ch1)
    z.writestr("OEBPS/ch2.xhtml", ch2)
    z.writestr("OEBPS/notes.xhtml", notes)
    z.writestr("OEBPS/nav.xhtml", f'<?xml version="1.0" encoding="utf-8"?><html {OPS}><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter 1: Notes</a></li><li><a href="ch2.xhtml">Chapter 2: Far</a></li><li><a href="notes.xhtml">Notes</a></li></ol></nav></body></html>')
    z.writestr("OEBPS/content.opf", '''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:uuid:12345678-1234-1234-1234-123456789abd</dc:identifier>
<dc:title>Notes and Links</dc:title><dc:creator>A. Test Author</dc:creator><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="notes" linear="no"/></spine></package>''')
