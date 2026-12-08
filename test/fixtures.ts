import JSZip from "jszip";

/** Build a small EPUB 3 in memory (nav doc, cover, two chapters, a non-linear note). */
export async function makeEpub(opts: { ncxOnly?: boolean } = {}): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );
  const navItem = opts.ncxOnly ? "" : `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`;
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test Book</dc:title><dc:creator>Ada Writer</dc:creator></metadata>
      <manifest>
        ${navItem}
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="cover" href="text/cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="note" href="text/note.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine toc="ncx"><itemref idref="cover"/><itemref idref="c1"/><itemref idref="c2"/><itemref idref="note" linear="no"/></spine>
    </package>`,
  );
  zip.file(
    "OEBPS/nav.xhtml",
    `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
      <nav epub:type="toc"><ol><li><a href="text/ch%201.xhtml">Chapter One (nav)</a></li><li><a href="text/ch2.xhtml#start">The Second</a></li></ol></nav>
    </body></html>`,
  );
  zip.file(
    "OEBPS/toc.ncx",
    `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>
      <navPoint id="n1"><navLabel><text>Chapter One (ncx)</text></navLabel><content src="text/ch%201.xhtml"/></navPoint>
      <navPoint id="n2"><navLabel><text>The Second</text></navLabel><content src="text/ch2.xhtml"/></navPoint>
    </navMap></ncx>`,
  );
  zip.file("OEBPS/text/cover.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="cover.jpg" alt="Cover"/></body></html>`);
  zip.file(
    "OEBPS/text/ch 1.xhtml",
    `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title><style>p{}</style></head><body>
      <section><h1>Chapter   One</h1>
        <p>It was a <em>bright</em> cold day
        in April.</p>
        <p>Line one<br/>Line two</p>
        <ul><li>apples</li><li>pears</li></ul>
        <table><tr><td>a</td><td>b</td></tr></table>
      </section></body></html>`,
  );
  zip.file(
    "OEBPS/text/ch2.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><div><div>Loose paragraph with no p tag.</div><p>Second chapter text.</p></div></body></html>`,
  );
  zip.file("OEBPS/text/note.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Non-linear note.</p></body></html>`);
  return zip.generateAsync({ type: "uint8array" });
}
