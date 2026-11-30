"""Checks bin/pdf-read against small PDFs this test writes itself.

    python3 tests/pdf-read.test.py

Covers indexing (outline, PDF page labels, footer labels when a PDF has none),
strip patterns, the scrambled-page flag, toc ranges, search, page lookup by
label, renders, the section cache, re-indexing when the source or the strip
patterns change, and the cache's own .gitignore. Needs poppler and swift; it
skips when either is missing.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "pdf-read"

failures = 0


def check(name, got, want):
    global failures
    ok = got == want
    failures += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + ("" if ok else f"\n      got  {got!r}\n      want {want!r}"))


def esc(s):
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def write_pdf(path, pages, outline=(), labels=None):
    """A minimal PDF: each page is a list of text lines, one Helvetica line each.

    outline: (title, depth, page) tuples in reading order, depth 0 or 1.
    labels:  a PageLabels /Nums array body, such as "0 << /S /D /P (A) >>".
    """
    objs = {}
    n_pages = len(pages)
    page_ids = [10 + 2 * i for i in range(n_pages)]
    for i, lines in enumerate(pages):
        ops = ["BT", "/F1 11 Tf", "14 TL", "72 740 Td"]
        for line in lines:
            ops.append(f"({esc(line)}) Tj T*")
        ops.append("ET")
        stream = "\n".join(ops).encode("latin-1")
        objs[page_ids[i] + 1] = b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"
        objs[page_ids[i]] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                             f"/Resources << /Font << /F1 4 0 R >> >> /Contents {page_ids[i] + 1} 0 R >>").encode()
    kids = " ".join(f"{p} 0 R" for p in page_ids)
    objs[2] = f"<< /Type /Pages /Kids [{kids}] /Count {n_pages} >>".encode()
    objs[4] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"

    # Outline tree: depth-0 items under the root, depth-1 items under the previous depth-0.
    ids = [1000 + k for k in range(len(outline))]
    parents, children = {}, {3: []}
    for k, (_, depth, _) in enumerate(outline):
        par = 3 if depth == 0 else next(ids[j] for j in range(k - 1, -1, -1) if outline[j][1] == 0)
        parents[ids[k]] = par
        children.setdefault(par, []).append(ids[k])
        children.setdefault(ids[k], [])
    for k, (title, _, page) in enumerate(outline):
        me = ids[k]
        sibs = children[parents[me]]
        pos = sibs.index(me)
        d = [f"/Title ({esc(title)})", f"/Parent {parents[me]} 0 R",
             f"/Dest [{page_ids[page - 1]} 0 R /XYZ 0 792 0]"]
        if pos > 0:
            d.append(f"/Prev {sibs[pos - 1]} 0 R")
        if pos < len(sibs) - 1:
            d.append(f"/Next {sibs[pos + 1]} 0 R")
        if children[me]:
            d += [f"/First {children[me][0]} 0 R", f"/Last {children[me][-1]} 0 R", f"/Count {len(children[me])}"]
        objs[me] = ("<< " + " ".join(d) + " >>").encode()
    top = children[3]
    if top:
        objs[3] = f"<< /Type /Outlines /First {top[0]} 0 R /Last {top[-1]} 0 R /Count {len(top)} >>".encode()
    else:
        objs[3] = b"<< /Type /Outlines /Count 0 >>"
    cat = "<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R"
    if labels:
        cat += f" /PageLabels << /Nums [{labels}] >>"
    objs[1] = (cat + " >>").encode()

    out = bytearray(b"%PDF-1.4\n")
    offsets = {}
    for num in sorted(objs):
        offsets[num] = len(out)
        out += b"%d 0 obj\n" % num + objs[num] + b"\nendobj\n"
    size = max(objs) + 1
    xref = len(out)
    out += b"xref\n0 %d\n" % size
    for num in range(size):
        out += (b"%010d 00000 n \n" % offsets[num]) if num in offsets else b"0000000000 65535 f \n"
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (size, xref)
    Path(path).write_bytes(bytes(out))


def pr(*args, cache, config=None):
    env = {**os.environ, "PDF_READ_CACHE": str(cache)}
    env.pop("PDF_READ_CONFIG", None)
    if config:
        env["PDF_READ_CONFIG"] = str(config)
    out = subprocess.run([str(SCRIPT), *args], capture_output=True, text=True, env=env)
    return out.returncode, out.stdout, out.stderr


PROSE = [
    "The lantern keeper walks the long road every night,",
    "and the travellers who meet her ask the way to the river.",
    "She tells them about the old bridge and the ferry beyond it,",
    "and warns them that the water rises quickly after rain.",
    "Most of them listen, and some of them come back to thank her.",
    "The road is quiet in winter, and the keeper reads by the fire,",
    "waiting for the first carts of spring to come over the hill.",
    "When they come, she lights the lanterns again and walks on.",
]
# A sidebar spliced mid-word, the way pdftotext breaks a narrow box.
SCRAMBLED = [
    "hen the river flo",
    "ods, the ferry stopsrunning",
    "and travellers mu st wait",
    "at the inn untilthe water",
    "falls aga in. The keep",
    "er says the rivernever",
    "floods twice in one sea",
    "son, but nobody beliebes her",
]
MARK = "Licensed to Test Reader (Ref 12345)"

if not (shutil.which("pdftotext") and shutil.which("pdftoppm") and shutil.which("swift")):
    print("SKIP  pdf-read tests need poppler (pdftotext, pdftoppm) and swift")
    sys.exit(0)

tmp = Path(tempfile.mkdtemp())
try:
    cache = tmp / "cache"

    # ---------- a labelled book with an outline ----------
    book = tmp / "Field Guide.pdf"
    pages = [
        ["Field Guide", MARK],
        ["Chapter One: Roads"] + PROSE + [MARK],
        PROSE + ["The ferryman's toll is two copper coins.", MARK],
        ["Chapter Two: Rivers"] + SCRAMBLED + PROSE[:3] + [MARK],
        ["Chapter Three: Hills"] + PROSE + [MARK],
    ]
    write_pdf(book, pages,
              outline=[("Roads", 0, 2), ("Ferries", 1, 3), ("Rivers", 0, 4), ("Hills", 0, 5)],
              labels="0 << /S /D /P (A) >> 3 << /S /D /P (B) >>")
    strip = r"^Licensed to .*\(Ref \d+\)$"

    code, out, err = pr("--strip", strip, "index", str(book), cache=cache)
    check("index exits 0", code, 0)
    check("index reports the PDF labels", "labels:   from the PDF, A1 .. B2" in out, True)
    check("cache root ignores everything in git", (cache / ".gitignore").read_text(), "*\n")
    bdir = next((cache / "books").iterdir())
    check("source copied into the cache", (bdir / "source.pdf").read_bytes(), book.read_bytes())
    meta = json.loads((bdir / "meta.json").read_text())
    check("labels from PDF", meta["labels"], ["A1", "A2", "A3", "B1", "B2"])
    check("only the scrambled page is suspect", meta["suspect"], [4])
    saved = "".join(p.read_text() for p in sorted((bdir / "text").glob("*.txt")))
    saved += "".join(p.read_text() for p in sorted((bdir / "search").glob("*.txt")))
    check("watermark stripped from saved text", "Licensed to" in saved, False)
    check("body text kept", "ferryman" in saved, True)

    code, out, _ = pr("--strip", strip, "toc", str(book), cache=cache)
    check("toc lists entries with ranges", out.splitlines(), [
        "Roads  [pdf 2-3, label A2-A3]",
        "  Ferries  [pdf 3, label A3]",
        "Rivers  [pdf 4, label B1]",
        "Hills  [pdf 5, label B2]",
    ])
    code, out, _ = pr("--strip", strip, "toc", str(book), "river", cache=cache)
    check("toc filters by term", out.splitlines(), ["Rivers  [pdf 4, label B1]"])
    code, out, _ = pr("--strip", strip, "toc", str(book), "ferr", cache=cache)
    check("filtered toc shows the ancestor path", out.splitlines(), ["Roads > Ferries  [pdf 3, label A3]"])

    code, out, _ = pr("--strip", strip, "search", str(book), "copper coins", cache=cache)
    check("search finds page, label and section", out.startswith("p3 (A3) [Ferries]: ..."), True)
    code, out, _ = pr("--strip", strip, "search", str(book), "Ref 12345", cache=cache)
    check("search never sees the watermark", out.strip(), "no matches")

    code, out, _ = pr("--strip", strip, "pages", str(book), "--label", "B1", cache=cache)
    check("pages by label", out.splitlines()[0].startswith("===== page 4 (label B1) [suspect:"), True)
    code, out, _ = pr("--strip", strip, "pages", str(book), "2", "3", cache=cache)
    heads = [l for l in out.splitlines() if l.startswith("=====")]
    check("pages by range, prose not flagged", heads,
          ["===== page 2 (label A2) =====", "===== page 3 (label A3) ====="])
    code, _, err = pr("--strip", strip, "pages", str(book), "9", cache=cache)
    check("out-of-range page fails", (code, "out of range" in err), (1, True))

    code, out, _ = pr("--strip", strip, "render", str(book), "4", cache=cache)
    png = Path(out.strip())
    check("render writes a PNG in the cache", (png.exists(), png.parent.parent == bdir,
                                              png.read_bytes()[:4] == b"\x89PNG"), (True, True, True))

    md = tmp / "rivers.md"
    md.write_text(f"# Rivers\n\nThe water rises after rain.\n{MARK}\n")
    code, out, _ = pr("--strip", strip, "section", "put", str(book), "rivers", str(md), cache=cache)
    check("section put stores the file", code, 0)
    code, out, _ = pr("--strip", strip, "section", "get", str(book), "rivers", cache=cache)
    check("section get returns it, watermark stripped", out, "# Rivers\n\nThe water rises after rain.\n")
    code, out, _ = pr("--strip", strip, "section", "list", str(book), cache=cache)
    check("section list", out.split()[0], "rivers")
    code, _, err = pr("--strip", strip, "section", "put", str(book), "../escape", str(md), cache=cache)
    check("section slug must be plain", code, 1)

    # Changing the strip patterns re-indexes; the watermark comes back without one.
    code, out, err = pr("search", str(book), "Ref 12345", cache=cache)
    check("strip change re-indexes", ("indexed 5 pages" in err, out.startswith("p1 ")), (True, True))
    code, out, _ = pr("info", str(book), cache=cache)
    check("info reports the repeated watermark", f"     5  {MARK}" in out, True)
    check("sections survive a re-index", "sections: 1 cleaned: rivers" in out, True)

    # A changed source is copied again.
    pages[2] = PROSE + ["The ferryman's toll is three silver coins."]
    write_pdf(book, pages, outline=[("Roads", 0, 2)], labels="0 << /S /D /P (A) >>")
    os.utime(book, (time.time() + 5, time.time() + 5))
    code, out, err = pr("search", str(book), "silver", cache=cache)
    check("changed source is copied and re-indexed", ("copying" in err, out.startswith("p3 (A3)")), (True, True))

    # ---------- a book without labels or an outline: footer numbers ----------
    plain = tmp / "extract.pdf"
    write_pdf(plain, [
        ["Cover art"],
        PROSE + ["41"],
        PROSE + ["Full page map"],
        PROSE + ["43"],
        PROSE + ["7"],
        PROSE + ["8"],
    ])
    code, out, _ = pr("index", str(plain), cache=cache)
    check("no outline is reported", "(none: use search" in out, True)
    pdir = [d for d in (cache / "books").iterdir() if d.name.startswith("extract-")][0]
    meta = json.loads((pdir / "meta.json").read_text())
    check("footer labels, gap filled, new numbering picked up", meta["labels"],
          [None, "41", "42", "43", "7", "8"])
    code, out, _ = pr("toc", str(plain), cache=cache)
    check("toc without outline points at search", out.strip(), "no outline; use `pdf-read search`")
    code, _, err = pr("pages", str(plain), "--label", "42", cache=cache)
    check("footer label lookup", code, 0)

    # ---------- config aliases ----------
    config = tmp / "books.json"
    config.write_text(json.dumps({"strip": [strip], "books": {"guide": {"path": str(book)}}}))
    code, out, _ = pr("search", "guide", "silver", cache=cache, config=config)
    check("alias from config", out.startswith("p3 (A3)"), True)
    code, _, err = pr("info", "nope", cache=cache, config=config)
    check("unknown alias lists the known ones", (code, "aliases: guide" in err), (1, True))
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{failures} failure(s)" if failures else "\nall passed")
sys.exit(1 if failures else 0)
