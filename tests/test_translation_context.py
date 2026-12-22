import csv
import io
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import fitz
import httpx
import openai

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import engine_progress  # noqa: E402
import translation_context  # noqa: E402


def make_pdf(path: Path, page_texts: list[str]):
    doc = fitz.open()
    for text in page_texts:
        page = doc.new_page()
        page.insert_textbox(fitz.Rect(36, 36, 560, 760), text, fontsize=10)
    doc.save(str(path))
    doc.close()


class TranslationContextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="lithub-ctx-")
        self.base = Path(self.tmp.name)

    def tearDown(self):
        os.environ.pop(translation_context.SYSTEM_CONTEXT_ENV, None)
        self.tmp.cleanup()

    def test_extract_sample_respects_max_page_and_samples_long_papers(self):
        short_pdf = self.base / "short.pdf"
        make_pdf(short_pdf, [
            "Title: 3D Gaussian Splatting for Real-Time Radiance Field Rendering.\n"
            "We propose 3D Gaussian Splatting (3DGS) for view synthesis.",
            "References\n[1] Mildenhall et al. NeRF.",
        ])
        body_only = translation_context.extract_document_sample(short_pdf, max_page=1)
        self.assertIn("3D Gaussian Splatting", body_only)
        self.assertNotIn("Mildenhall", body_only)

        # Build a >32k char multi-page paper to exercise long-document skeleton sampling.
        long_pdf = self.base / "long.pdf"
        pages = [
            "Abstract\nWe introduce Latent Diffusion Transformer (LDT) for synthesis.\n" + ("Intro body text. " * 220),
        ]
        for idx in range(2, 16):
            pages.append(
                f"{idx}. Method Component {idx}\n"
                f"Figure {idx}: Architecture of Latent Diffusion Transformer.\n"
                + (f"Detailed derivation on page {idx} with backbone and ablation study. " * 60)
            )
        pages.append("16. Conclusion\nOur Latent Diffusion Transformer achieves state-of-the-art fidelity.")
        make_pdf(long_pdf, pages)

        sampled = translation_context.extract_document_sample(long_pdf)
        self.assertIn("[论文前半部分]", sampled)
        self.assertIn("[论文后半部分]", sampled)
        self.assertIn("LDT: Latent Diffusion Transformer", sampled)
        self.assertIn("Figure ", sampled)
        self.assertIn("Conclusion", sampled)

    def test_parse_brief_handles_think_tags_fences_and_filters_stopwords(self):
        raw = """<think>Analyzing terminology...</think>
Here is the JSON:
```json
{
  "domain": "计算机视觉 / 神经渲染",
  "summary": "本文提出 3DGS 方法，通过各向异性三维高斯实现实时新视角合成。",
  "abbreviations": [
    {"abbr": "3DGS", "meaning": "3D Gaussian Splatting（三维高斯泼溅，保留缩写 3DGS）"},
    {"abbr": "3dgs", "meaning": "duplicate should be dropped"}
  ],
  "terms": [
    {"source": "Gaussian Splatting", "target": "高斯泼溅"},
    {"source": "Mip-NeRF", "target": "Mip-NeRF"},
    {"source": "RL", "target": "强化学习"},
    {"source": "method", "target": "方法"},
    {"source": "dataset", "target": "数据集"},
    {"source": "Ablation Study", "target": "消融实验"}
  ]
}
```"""
        brief = translation_context.parse_brief_response(raw)
        self.assertIsNotNone(brief)
        self.assertEqual(brief["domain"], "计算机视觉 / 神经渲染")
        self.assertEqual(len(brief["abbreviations"]), 1)
        sources = [t["source"] for t in brief["terms"]]
        self.assertIn("Gaussian Splatting", sources)
        self.assertIn("Mip-NeRF", sources)
        self.assertIn("RL", sources)
        self.assertNotIn("method", sources)
        self.assertNotIn("dataset", sources)

        system_prompt, csv_text, hs_terms = translation_context.build_artifacts(brief, "zh")
        # Short ASCII term 'RL' must be routed to system prompt, NOT Hyperscan CSV.
        self.assertIn("RL -> 强化学习", system_prompt)
        self.assertIn("3DGS", system_prompt)
        self.assertIn("计算机视觉 / 神经渲染", system_prompt)
        hs_sources = [t["source"] for t in hs_terms]
        self.assertNotIn("RL", hs_sources)
        self.assertIn("Gaussian Splatting", hs_sources)
        self.assertIn("Mip-NeRF", hs_sources)

        rows = list(csv.DictReader(io.StringIO(csv_text)))
        self.assertEqual({r["source"]: r["target"] for r in rows}, {
            "Gaussian Splatting": "高斯泼溅",
            "Mip-NeRF": "Mip-NeRF",
            "Ablation Study": "消融实验",
        })
        self.assertTrue(all(r["tgt_lng"] == "zh" for r in rows))

    def test_attach_system_context_injects_stable_system_message_and_isolates_cache(self):
        captured = []
        cache_params = {}

        class FakeCompletions:
            def create(self, **kwargs):
                captured.append(kwargs["messages"])
                return "ok"

        fake_translator = SimpleNamespace(
            client=SimpleNamespace(chat=SimpleNamespace(completions=FakeCompletions())),
            add_cache_impact_parameters=lambda k, v: cache_params.__setitem__(k, v),
        )
        ctx = "学科：机器学习\n主旨：测试全局上下文。"
        translation_context.attach_system_context(fake_translator, ctx)
        # Idempotent second attach must not wrap twice
        translation_context.attach_system_context(fake_translator, ctx)

        orig_messages = [{"role": "user", "content": "Translate this paragraph."}]
        fake_translator.client.chat.completions.create(model="gpt-4o-mini", messages=orig_messages)
        self.assertEqual(len(orig_messages), 1)  # caller list not mutated
        self.assertEqual(captured[0][0], {"role": "system", "content": ctx})
        self.assertEqual(captured[0][1], {"role": "user", "content": "Translate this paragraph."})
        self.assertIn("lithub_context", cache_params)

        # Existing system message should merge cleanly
        fake_translator.client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[{"role": "system", "content": "Extra rule."}, {"role": "user", "content": "Hi"}],
        )
        self.assertEqual(captured[1][0]["role"], "system")
        self.assertIn(ctx, captured[1][0]["content"])
        self.assertIn("Extra rule.", captured[1][0]["content"])

    def test_prepare_writes_artifacts_skips_bing_degrades_soft_errors_and_raises_auth(self):
        pdf_path = self.base / "paper.pdf"
        make_pdf(pdf_path, [
            "Attention Is All You Need. We propose the Transformer architecture based solely on "
            "self-attention mechanisms, dispensing with recurrence and convolutions entirely."
        ])
        out_dir = self.base / "out"

        bing_settings = SimpleNamespace(
            translate_engine_settings=SimpleNamespace(translate_engine_type="Bing"),
            translation=SimpleNamespace(lang_out="zh"),
        )
        self.assertIsNone(translation_context.prepare(pdf_path, bing_settings, out_dir))

        openai_settings = SimpleNamespace(
            translate_engine_settings=SimpleNamespace(
                translate_engine_type="OpenAI",
                openai_base_url="https://api.example.com/v1",
                openai_api_key="sk-test",
                openai_model="test-model",
                openai_timeout=30,
            ),
            translation=SimpleNamespace(lang_out="zh"),
        )

        # Success path
        good_json = '{"domain":"自然语言处理","summary":"提出纯注意力架构 Transformer。","terms":[{"source":"Self-Attention","target":"自注意力"},{"source":"Transformer","target":"Transformer"}]}'
        with patch.object(translation_context, "_call_prepass_llm", return_value=good_json):
            res = translation_context.prepare(pdf_path, openai_settings, out_dir)
        self.assertIsNotNone(res)
        self.assertEqual(res["term_count"], 2)
        self.assertTrue(Path(res["brief_file"]).is_file())
        self.assertTrue(Path(res["system_context_file"]).is_file())
        self.assertTrue(Path(res["glossary_file"]).is_file())

        # Soft failure (malformed JSON) degrades gracefully
        with patch.object(translation_context, "_call_prepass_llm", return_value="not valid json at all"):
            self.assertIsNone(translation_context.prepare(pdf_path, openai_settings, out_dir))

        # Auth failure (HTTP 401) re-raises immediately for actionable error reporting
        req = httpx.Request("POST", "https://api.example.com/v1/chat/completions")
        resp = httpx.Response(401, request=req)
        err_401 = openai.AuthenticationError("bad key", response=resp, body=None)
        with patch.object(translation_context, "_call_prepass_llm", side_effect=err_401):
            with self.assertRaises(openai.AuthenticationError):
                translation_context.prepare(pdf_path, openai_settings, out_dir)

    def test_engine_progress_knows_analyze_context_stage(self):
        self.assertIn(engine_progress.ANALYZE_CONTEXT, engine_progress.STARTUP_STAGES)
        line = engine_progress.stage_line(engine_progress.ANALYZE_CONTEXT)
        self.assertEqual(engine_progress.parse(line), (None, engine_progress.ANALYZE_CONTEXT))
        self.assertIn("全文语境", engine_progress.stage_label(engine_progress.ANALYZE_CONTEXT))


if __name__ == "__main__":
    unittest.main()
