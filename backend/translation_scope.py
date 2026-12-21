"""Find the end of a paper locally, before pdf2zh sends text to a translator."""
import re
import unicodedata

import pymupdf as pdf


_HEADING = re.compile(
    r"(?:(?:\d+(?:\.\d+)*|[IVXLCDM]+)[.)、]?\s*)?"
    r"(?:references(?: and notes)?|bibliography|works cited|literature cited|"
    r"appendix|appendices|supplementary (?:material[s]?|information)|"
    r"参考文献|參考文獻|附录|附錄|补充材料)"
    r"(?:\s*[.:：、])?", re.I)
_APPENDIX = re.compile(
    r"(?:appendix\s+|附[录錄]\s*)(?:[A-Z]|\d+)(?:[.:：、\s–—-]+.{0,90})?|"
    r"(?:appendix|附[录錄])\s*[:：–—-]\s*.{1,90}", re.I)


def _lines(page):
    for block in page.get_text("dict", flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES)["blocks"]:
        for line in block.get("lines", []):
            text = "".join(s["text"] for s in line["spans"])
            text = " ".join(unicodedata.normalize("NFKC", text).split())
            if text:
                yield pdf.Rect(line["bbox"]), text, any(s["flags"] & 16 for s in line["spans"])


def _heading(text, bold):
    if _HEADING.fullmatch(text) or re.fullmatch(r"参考文献|參考文獻|附录|附錄", text.replace(" ", "")):
        return True
    if not _APPENDIX.fullmatch(text):
        return False
    # Avoid prose such as "Appendix A contains the complete proof."
    if text.endswith(".") and len(text.split()) > 2:
        return False
    return bold or bool(re.fullmatch(r"(?:appendix\s+|附[录錄]\s*)(?:[A-Z]|\d+)[.:：、]?", text, re.I)
                        or re.search(r"[:：–—]|\s[A-Z0-9]\.?\s+[A-Z]|^附[录錄]\s*[A-Z0-9]\s*[一-龥]", text))


def _regions(page, lines, title):
    """Return complementary body and tail rectangles in reading order."""
    w, h = page.rect.width, page.rect.height
    mid = w / 2
    left = sum(r.x1 <= mid and r.width > w * .18 for r, _, _ in lines)
    right = sum(r.x0 >= mid and r.width > w * .18 for r, _, _ in lines)
    columns = left >= 2 and right >= 2 and not title.x0 < mid < title.x1
    y = max(0, title.y0 - 1)
    if columns and title.x0 >= mid:
        return [pdf.Rect(0, 0, mid, h), pdf.Rect(mid, 0, w, y)], [pdf.Rect(mid, y, w, h)]
    if columns:
        return [pdf.Rect(0, 0, mid, y)], [pdf.Rect(0, y, mid, h), pdf.Rect(mid, 0, w, h)]
    return [pdf.Rect(0, 0, w, y)], [pdf.Rect(0, y, w, h)]


def find_boundary(doc):
    for page in doc:
        if page.rotation:
            continue
        lines = list(_lines(page))
        for rect, text, bold in lines:
            if not _heading(text, bold):
                continue
            if any(t.lower() in ("contents", "table of contents", "目录") for _, t, _ in lines):
                continue
            body, tail = _regions(page, lines, rect)
            # A page number above the heading is not body text.
            mixed = any(any(region.contains((r.tl + r.br) * .5) for region in body)
                        and (len(t) > 3 or not t.isnumeric())
                        for r, t, _ in lines)
            if page.number or mixed:
                return page.number, body if mixed else [], tail
    return None


def _remove(page, areas):
    for rect in areas:
        if not rect.is_empty:
            page.add_redact_annot(rect, fill=False)
    page.apply_redactions(images=1, graphics=1)


def prepare(source, temporary):
    """Return engine input, last page (1-based) and mixed-page overlay."""
    with pdf.open(source) as doc:
        boundary = find_boundary(doc)
        if not boundary:
            return source, None, None
        index, body, tail = boundary
        if not body:
            return source, index, None
        # Work on copies. Keep the skipped part as selectable vector text.
        with pdf.open() as overlay:
            overlay.insert_pdf(doc, from_page=index, to_page=index, links=False, annots=False)
            _remove(overlay[0], body)
            overlay.save(temporary / "tail.pdf")
        _remove(doc[index], tail)
        masked = temporary / "body.pdf"
        doc.save(masked, garbage=1)
        return str(masked), index + 1, (index, len(doc))


def restore(folder, temporary, mixed):
    index, count = mixed
    with pdf.open(temporary / "tail.pdf") as overlay:
        for path in folder.glob("*.pdf"):
            if not path.stem.endswith(("mono", "dual")):
                continue
            with pdf.open(path) as result:
                if len(result) not in (count, 2 * count):
                    raise ValueError("译文页数与原文不一致")
                copies = len(result) // count
                for n in range(index * copies, (index + 1) * copies):
                    page = result[n]
                    page.show_pdf_page(page.rect, overlay, 0)
                result.saveIncr()
