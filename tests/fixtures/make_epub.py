# python3 make_epub.py out.epub [--revised]
# --revised: a "new edition" with an extra paragraph at the start of each chapter,
# so stored highlight positions no longer match and must be found again.
import sys, zipfile, base64
out = sys.argv[1]
revised = "--revised" in sys.argv
chapters = [
 ("Chapter 1: The Map", ["The map is not the territory. A map is a model of a place, and every model leaves things out.",
   "When we confuse the map with the territory, we argue about the drawing instead of the land.",
   "Korzybski wanted readers to notice the gap between words and the things they stand for."] * 6),
 ("Chapter 2: Abstraction", ["Every description is an abstraction: it keeps some details and drops others.",
   "Abstraction is not a flaw. It is how we think at all, but we should know which details we dropped.",
   "A good note keeps the link back to the source, so we can check what was left out."] * 6),
 ("Chương 3: Bản đồ và lãnh thổ", ["Bản đồ không phải là lãnh thổ. Mỗi mô hình đều bỏ qua một số chi tiết.",
   "Khi đọc sách, ta ghi chú để nối ý mới với những gì đã biết.",
   "Ghi chú tốt luôn giữ liên kết về nguồn gốc của nó."] * 6),
]
if revised:
    chapters = [(t, ["Added in the second edition: this paragraph is new."] + paras) for t, paras in chapters]
png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
with zipfile.ZipFile(out, "w") as z:
    z.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
    z.writestr("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
    items, spine, nav = [], [], []
    for i, (title, paras) in enumerate(chapters, 1):
        body = "".join(f"<p>{p}</p>" for p in paras)
        z.writestr(f"OEBPS/ch{i}.xhtml", f'<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>{title}</title></head><body><h1>{title}</h1>{body}</body></html>')
        items.append(f'<item id="ch{i}" href="ch{i}.xhtml" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="ch{i}"/>')
        nav.append(f'<li><a href="ch{i}.xhtml">{title}</a></li>')
    z.writestr("OEBPS/nav.xhtml", '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>' + "".join(nav) + '</ol></nav></body></html>')
    z.writestr("OEBPS/cover.png", png)
    z.writestr("OEBPS/content.opf", f'''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:uuid:12345678-1234-1234-1234-123456789abc</dc:identifier>
<dc:title>Maps and Territories</dc:title><dc:creator>A. Test Author</dc:creator><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta><meta name="cover" content="cover"/>
</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/>{"".join(items)}</manifest>
<spine>{"".join(spine)}</spine></package>''')
