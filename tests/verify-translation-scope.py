"""Synthetic papers only. Check both engine input and reconstructed PDFs."""
from pathlib import Path
import sys
import tempfile

import pymupdf as pdf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import translation_scope as scope


def mixed_page(column):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        src = root / "paper.pdf"
        work = root / "work"
        work.mkdir()
        with pdf.open() as d:
            d.new_page().insert_text((50, 80), "Introduction to the research")
            p = d.new_page(width=600, height=800)
            for x in ([45, 325] if column else [45]):
                label = "Excluded" if column == "left" and x == 325 else "Body"
                for y in (80, 108):
                    p.insert_text((x, y), f"{label} content with many details {x} {y}")
            x = 325 if column == "right" else 45
            p.insert_text((x, 160), "References")
            p.insert_text((x, 190), "Excluded reference in bibliography")
            d.new_page().insert_text((50, 80), "Appendix A")
            d.save(src)
        original = src.read_bytes()
        masked, last, mixed = scope.prepare(src, work)
        assert last == 2 and mixed == (1, 3)
        with pdf.open(masked) as d:
            text = d[1].get_text()
            assert "Excluded" not in text and "References" not in text
            assert text.count("Body") == (4 if column == "right" else 2)
            d.save(root / "paper.mono.pdf")
            with pdf.open() as dual:
                for i in range(len(d)):
                    for _ in range(2):
                        dual.insert_pdf(d, from_page=i, to_page=i)
                dual.save(root / "paper.dual.pdf")
        scope.restore(root, work, mixed)
        assert src.read_bytes() == original
        with pdf.open(src) as d:
            for kind, copies in (("mono", 1), ("dual", 2)):
                with pdf.open(root / f"paper.{kind}.pdf") as out:
                    assert len(out) == len(d) * copies
                    for page in out:
                        expected = d[page.number // copies]
                        assert sorted(page.get_text().split()) == sorted(expected.get_text().split())
                        assert page.get_pixmap().samples == expected.get_pixmap().samples


for column in (None, "left", "right"):
    mixed_page(column)
for title in ("References", "VII. REFERENCES", "Bibliography", "Appendix A: Experiments",
              "Appendices", "Supplementary Material", "参考文献", "附录 A"):
    with pdf.open() as d:
        p = d.new_page()
        p.insert_text((50, 80), "Table of Contents")
        p.insert_text((50, 180), "References")
        p = d.new_page()
        p.insert_text((50, 80), "See Appendix B for further details.")
        p.insert_text((50, 112), "Appendix A contains the complete proof.")
        assert scope.find_boundary(d) is None
        d.new_page().insert_text((50, 80), title, fontname="china-s" if not title.isascii() else "helv")
        result = scope.find_boundary(d)
        assert result and result[:2] == (2, []), title
print("PASS body-only translation, mixed columns, original pages, headings and false matches")
