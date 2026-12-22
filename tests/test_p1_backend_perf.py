import importlib
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import fitz

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))


def make_pdf(path: Path, text: str):
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((72, 72), text)
    doc.save(str(path))
    doc.close()


class BackendP1PerformanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="lithub-p1-perf-")
        self.base = Path(self.tmp.name)
        self.old_env = {k: os.environ.get(k) for k in ("LITHUB_DATA_DIR", "LITHUB_PROGRAM_DIR", "LITHUB_PDF_DEFAULT_DIR")}
        os.environ["LITHUB_DATA_DIR"] = str(self.base / "data")
        os.environ["LITHUB_PROGRAM_DIR"] = str(self.base / "program")
        os.environ["LITHUB_PDF_DEFAULT_DIR"] = str(self.base / "pdfs")
        for mod in ("paths", "search_index", "store"):
            sys.modules.pop(mod, None)
        self.paths = importlib.import_module("paths")
        self.search_index = importlib.import_module("search_index")
        self.store_mod = importlib.import_module("store")
        self.store = self.store_mod.store

    def tearDown(self):
        self.search_index.close()
        for k, v in self.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def test_transient_task_progress_skips_disk_flush_and_non_note_skips_note_save(self):
        pdf = self.base / "sample.pdf"
        make_pdf(pdf, "Sample paper content for flush tests")
        paper = self.store.add_paper(pdf, "sample.pdf", 1, "Sample Paper")
        task = self.store.add_task(paper["id"])

        with patch.object(self.store, "_flush", wraps=self.store._flush) as spy_flush:
            self.store.update_task(task["id"], progress=35, note="正在翻译")
            self.assertEqual(spy_flush.call_count, 0)
            self.assertEqual(self.store.get_task(task["id"])["progress"], 35)

            self.store.update_task(task["id"], status="done", progress=100, note="完成")
            self.assertEqual(spy_flush.call_count, 1)

        with patch.object(self.store._note_storage, "save", wraps=self.store._note_storage.save) as spy_note_save:
            self.store.update_paper(paper["id"], fav=True)
            self.assertEqual(spy_note_save.call_count, 0)
            self.store.add_note(paper["id"], title="N1", content="hello")
            self.assertEqual(spy_note_save.call_count, 1)

        listed = self.store.list_papers()
        self.assertEqual(listed[0]["note_count"], 1)

    def test_fts_force_reindex_remove_when_disconnected_and_like_escape(self):
        en_pdf = self.base / "en.pdf"
        zh_v1 = self.base / "zh_v1.pdf"
        zh_v2 = self.base / "zh_v2.pdf"
        make_pdf(en_pdf, "Attention Is All You Need 100% pure")
        make_pdf(zh_v1, "Old translated alpha marker")
        make_pdf(zh_v2, "New translated omega marker")

        self.assertTrue(self.search_index.index_paper("p1", en_pdf, "en"))
        self.assertTrue(self.search_index.index_paper("p1", zh_v1, "zh", force=True))
        self.assertTrue(any(r["paper_id"] == "p1" for r in self.search_index.search("alpha")))

        # Retranslation with force=True must replace stale .zh.txt and FTS content
        self.assertTrue(self.search_index.index_paper("p1", zh_v2, "zh", force=True))
        self.assertFalse(any(r["paper_id"] == "p1" for r in self.search_index.search("alpha")))
        self.assertTrue(any(r["paper_id"] == "p1" for r in self.search_index.search("omega")))

        # Short LIKE search must escape SQL wildcards (% / _)
        self.assertEqual(self.search_index.search("_"), [])
        self.assertTrue(any(r["paper_id"] == "p1" for r in self.search_index.search("%")))

        # remove_paper must still clean FTS even if _conn is closed/None
        self.search_index.close()
        self.search_index.remove_paper("p1")
        self.assertEqual(self.search_index.search("Attention"), [])

    def test_cleanup_orphan_note_images_preserves_referenced_trashed_and_fresh(self):
        pdf = self.base / "paper.pdf"
        make_pdf(pdf, "Paper text")
        paper = self.store.add_paper(pdf, "paper.pdf", 1, "Paper")
        img_dir = self.store.note_images_dir
        img_dir.mkdir(parents=True, exist_ok=True)

        used_name = "a" * 32 + ".png"
        trashed_name = "b" * 32 + ".png"
        orphan_old_name = "c" * 32 + ".png"
        orphan_fresh_name = "d" * 32 + ".png"
        for name in (used_name, trashed_name, orphan_old_name, orphan_fresh_name):
            (img_dir / name).write_bytes(b"png")

        old_ts = time.time() - 7200
        for name in (used_name, trashed_name, orphan_old_name):
            os.utime(img_dir / name, (old_ts, old_ts))

        self.store.add_note(paper["id"], title="Keep", content=f"![img](/api/notes/image/{used_name})")
        n_trash = self.store.add_note(paper["id"], title="Trash", content=f"![img](/api/notes/image/{trashed_name})")
        self.store.delete_note(paper["id"], n_trash["id"])

        removed = self.store.cleanup_orphan_note_images(min_age_seconds=3600)
        self.assertEqual(removed, 1)
        self.assertTrue((img_dir / used_name).exists())
        self.assertTrue((img_dir / trashed_name).exists())
        self.assertTrue((img_dir / orphan_fresh_name).exists())
        self.assertFalse((img_dir / orphan_old_name).exists())


if __name__ == "__main__":
    unittest.main()
