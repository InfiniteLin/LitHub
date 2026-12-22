"""Two-stage document context pre-pass for LLM PDF translation.

Stage 1 (Pre-pass):
  Reads the paper body once via PyMuPDF (full text for regular papers, structured
  skeleton + captions + abbreviation definitions for very long papers) and asks the
  configured OpenAI-compatible LLM once to produce a compact Document Brief:
    - discipline / subfield
    - concise Chinese summary of the paper's core topic & methodology
    - key short abbreviations & symbols
    - domain terms (distinguishing fixed Chinese translations vs. terms kept in English)

Stage 2 (Dual-track injection):
  - Track A (System Prompt): stable `role: "system"` message shared byte-for-byte
    across every paragraph request (maximizing provider Prompt Caching), carrying the
    discipline, paper summary, short abbreviations, and academic translation rules.
  - Track B (Internal Glossary CSV): cleaned multi-character domain terms handed to
    BabelDOC's built-in Hyperscan matcher so each paragraph only receives the handful
    of terms that actually appear in that paragraph.

Any soft failure during the pre-pass (empty text, network/timeout blip, malformed JSON)
degrades gracefully so the underlying translation still proceeds uninterrupted.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import os
from pathlib import Path
import re
import unicodedata

import httpx
import openai
import pymupdf

FULL_TEXT_CHAR_LIMIT = 32_000
HEAD_SAMPLE_CHARS = 18_000
TAIL_SAMPLE_CHARS = 8_000
MIDDLE_EXTRACT_CHARS = 6_000
MAX_TERMS = 60
MAX_ABBREVIATIONS = 20
PREPASS_TIMEOUT = 60.0

SYSTEM_CONTEXT_ENV = "LITHUB_SYSTEM_CONTEXT_FILE"

_GENERIC_STOPWORDS = {
    "abstract", "introduction", "method", "methods", "methodology", "experiment",
    "experiments", "result", "results", "discussion", "conclusion", "conclusions",
    "related work", "references", "appendix", "figure", "table", "section", "paper",
    "model", "models", "data", "dataset", "datasets", "system", "systems", "approach",
    "framework", "algorithm", "problem", "task", "tasks", "analysis", "evaluation",
    "performance", "training", "testing", "input", "output", "network", "networks",
    "learning", "function", "value", "values", "number", "study", "work", "based",
    "using", "proposed", "existing", "previous", "different", "various", "however",
    "therefore", "moreover", "furthermore", "et al", "e.g", "i.e",
}

_ABBR_DEF_RE = re.compile(
    r"\b((?:[A-Z][A-Za-z0-9\-/]*(?:\s+(?:of|for|and|in|on|with|to|via|by|the))?\s+){1,6}[A-Z][A-Za-z0-9\-/]+)\s*\(([A-Z][A-Za-z0-9\-/]{1,12})\)"
)
_CAPTION_OR_HEADING_RE = re.compile(
    r"^(?:(?:figure|fig\.|table|tab\.|algorithm|alg\.)\s*\d+[\.:：]?|"
    r"(?:\d+(?:\.\d+){0,2}|[IVX]+)\.?\s+[A-Z][^\n]{2,80})",
    re.I,
)
_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.I)
_FENCE_RE = re.compile(r"```(?:json)?\s*(\{.*?\})\s*```", re.DOTALL | re.I)


def _clean_text(text: str) -> str:
    text = unicodedata.normalize("NFKC", text or "")
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\u00ad", "")
    text = re.sub(r"([A-Za-z])-\n([A-Za-z])", r"\1\2", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def extract_document_sample(pdf_path: str | Path, *, max_page: int | None = None) -> str:
    """Extract paper body text for global pre-reading.

    Papers within FULL_TEXT_CHAR_LIMIT are passed in full; longer documents keep
    head (title/abstract/intro/method), middle section headings & captions,
    abbreviation definitions, and tail (experiments/conclusion).
    """
    with pymupdf.open(str(pdf_path)) as doc:
        page_count = len(doc)
        if page_count <= 0:
            return ""
        limit = min(page_count, max_page) if (max_page and max_page > 0) else page_count
        pages = []
        for idx in range(limit):
            raw = _clean_text(doc[idx].get_text("text") or "")
            if raw:
                pages.append(raw)

    full = "\n\n".join(pages)
    if not full:
        return ""
    if len(full) <= FULL_TEXT_CHAR_LIMIT:
        return full

    head = full[:HEAD_SAMPLE_CHARS].rstrip()
    tail = full[-TAIL_SAMPLE_CHARS:].lstrip()
    middle_raw = full[HEAD_SAMPLE_CHARS:len(full) - TAIL_SAMPLE_CHARS]

    highlights: list[str] = []
    seen_lines: set[str] = set()
    budget = MIDDLE_EXTRACT_CHARS
    for line in middle_raw.splitlines():
        s = line.strip()
        if not s or len(s) > 220:
            continue
        if _CAPTION_OR_HEADING_RE.match(s) and s not in seen_lines:
            seen_lines.add(s)
            highlights.append(s)
            budget -= len(s) + 1
            if budget <= 0:
                break

    abbr_defs: list[str] = []
    seen_abbrs: set[str] = set()
    for match in _ABBR_DEF_RE.finditer(full):
        full_name = " ".join(match.group(1).split())
        abbr = match.group(2).strip()
        if abbr in seen_abbrs or len(full_name.split()) > 8:
            continue
        seen_abbrs.add(abbr)
        abbr_defs.append(f"{abbr}: {full_name}")
        if len(abbr_defs) >= 30:
            break

    sections = ["[论文前半部分]", head]
    if highlights:
        sections.extend(["[中段章节标题与图表说明]", "\n".join(highlights)])
    if abbr_defs:
        sections.extend(["[文中出现的缩写定义]", "\n".join(abbr_defs)])
    sections.extend(["[论文后半部分]", tail])
    return "\n\n".join(sections)


def _target_language_name(lang_out: str) -> str:
    code = (lang_out or "zh").strip().lower().replace("_", "-")
    mapping = {
        "zh": "简体中文",
        "zh-cn": "简体中文",
        "zh-hans": "简体中文",
        "zh-tw": "繁體中文",
        "zh-hant": "繁體中文",
        "en": "English",
        "ja": "日本語",
        "ko": "한국어",
    }
    return mapping.get(code, lang_out or "简体中文")


def _build_prepass_messages(sample_text: str, lang_out: str) -> list[dict[str, str]]:
    target_name = _target_language_name(lang_out)
    system_msg = (
        "你是一位资深学术论文审稿与专业翻译专家。你的任务是在正式逐段翻译之前，"
        "先通读整篇论文，提炼出一份紧凑、精准的「全文语境与专业术语表」JSON，"
        "以帮助后续逐段翻译保持专业名词准确且全文统一。\n"
        "请严格遵守以下要求：\n"
        "1. 只输出一个合法的 JSON 对象，不要包含任何解释、前后缀或 Markdown 以外的内容。\n"
        f"2. 目标译文语言：{target_name}。\n"
        "3. `terms` 只收录本论文真正关键的专业术语、领域概念、作者提出的方法/模块名、核心指标与易误译多义词（最多 55 条）：\n"
        "   - 对于模型名、基准数据集、知名框架、代码标识符或学界惯用不翻的专有名词（如 Transformer、LoRA、ImageNet、ResNet、BERT、BLEU 等），"
        "     将 `target` 设为英文原词本身（例如 {\"source\": \"ImageNet\", \"target\": \"ImageNet\"}），防止被强行直译；\n"
        "   - 对于有标准中文译名的专业术语（如 Ablation Study -> 消融实验，Backbone -> 主干网络，Ground Truth -> 真实标注/真值），"
        "     给出该论文所属细分领域最地道、唯一的中文译名；\n"
        "   - 不要收录普通通用词汇（如 method、result、paper、figure、table 等）。\n"
        "4. `abbreviations` 收录论文中反复出现的核心短缩写（如 3DGS、RLHF、SFT、KV 等，最多 20 条），写明全称和译法建议。\n"
        "5. `summary` 用 150~250 字简洁概括论文的研究背景、核心方法与贡献，帮助后续逐段翻译理解上下文与代词指代。"
    )
    user_msg = (
        "请阅读以下论文正文并输出如下 JSON 结构：\n"
        '{\n'
        '  "domain": "学科与具体研究方向",\n'
        '  "summary": "150~250字全文核心主旨与方法概述",\n'
        '  "abbreviations": [{"abbr": "缩写", "meaning": "英文全称与中文译法/是否保留英文"}],\n'
        '  "terms": [{"source": "英文专业术语", "target": "统一译名或保留英文"}]\n'
        '}\n\n'
        f"论文正文：\n{sample_text}"
    )
    return [
        {"role": "system", "content": system_msg},
        {"role": "user", "content": user_msg},
    ]


def parse_brief_response(raw: str) -> dict | None:
    """Robustly extract and validate the JSON brief returned by an LLM."""
    if not raw or not isinstance(raw, str):
        return None
    cleaned = _THINK_RE.sub("", raw).strip()
    candidate = cleaned
    fenced = _FENCE_RE.search(cleaned)
    if fenced:
        candidate = fenced.group(1).strip()
    else:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end > start:
            candidate = cleaned[start:end + 1]
    try:
        data = json.loads(candidate)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None

    domain = " ".join(str(data.get("domain") or "").split())[:120]
    summary = " ".join(str(data.get("summary") or "").split())[:600]

    abbreviations: list[dict[str, str]] = []
    seen_abbr: set[str] = set()
    raw_abbrs = data.get("abbreviations")
    if isinstance(raw_abbrs, list):
        for item in raw_abbrs:
            if not isinstance(item, dict):
                continue
            abbr = " ".join(str(item.get("abbr") or "").split())[:30]
            meaning = " ".join(str(item.get("meaning") or "").split())[:160]
            if not abbr or not meaning:
                continue
            key = abbr.lower()
            if key in seen_abbr:
                continue
            seen_abbr.add(key)
            abbreviations.append({"abbr": abbr, "meaning": meaning})
            if len(abbreviations) >= MAX_ABBREVIATIONS:
                break

    terms: list[dict[str, str]] = []
    seen_terms: set[str] = set()
    raw_terms = data.get("terms")
    if isinstance(raw_terms, list):
        for item in raw_terms:
            if not isinstance(item, dict):
                continue
            src = " ".join(str(item.get("source") or "").split())[:100]
            tgt = " ".join(str(item.get("target") or "").split())[:100]
            if not src or not tgt or "\n" in src or "\n" in tgt:
                continue
            norm = src.lower()
            if norm in seen_terms or norm in _GENERIC_STOPWORDS:
                continue
            if not re.search(r"[A-Za-z\u3400-\u9fff]", src):
                continue
            seen_terms.add(norm)
            terms.append({"source": src, "target": tgt})
            if len(terms) >= MAX_TERMS:
                break

    if not (domain or summary or abbreviations or terms):
        return None
    return {
        "domain": domain,
        "summary": summary,
        "abbreviations": abbreviations,
        "terms": terms,
    }


def _safe_for_hyperscan(term: str) -> bool:
    """BabelDOC's Hyperscan compiles terms with HS_FLAG_CASELESS and no word boundaries.

    Very short pure-ASCII terms (<= 3 chars, e.g., 'AI', 'RL', 'IT') can false-match
    inside unrelated English words ('training', 'world'). Route those to the fixed
    System Prompt instead of the Hyperscan CSV.
    """
    stripped = term.strip()
    if len(stripped) >= 4:
        return True
    # CJK terms of 2+ chars don't suffer from ASCII word-substring false positives.
    if re.search(r"[\u3400-\u9fff]", stripped) and len(stripped) >= 2:
        return True
    return False


def build_artifacts(brief: dict, lang_out: str) -> tuple[str, str, list[dict[str, str]]]:
    """Split the structured brief into:
      1) fixed System Context prompt (shared across all paragraphs for Prompt Caching)
      2) CSV text for BabelDOC's Hyperscan per-paragraph glossary injection
      3) filtered list of Hyperscan glossary entries
    """
    hyperscan_terms: list[dict[str, str]] = []
    short_terms: list[dict[str, str]] = []
    for item in brief.get("terms") or []:
        if _safe_for_hyperscan(item["source"]):
            hyperscan_terms.append(item)
        else:
            short_terms.append(item)

    target_name = _target_language_name(lang_out)
    lines = [
        f"你是专业的学术论文翻译引擎，正在将一篇学术论文逐段翻译为{target_name}。",
        "请结合以下全文背景进行准确、流畅、术语一致的学术翻译：",
    ]
    if brief.get("domain"):
        lines.append(f"- 学科与研究方向：{brief['domain']}")
    if brief.get("summary"):
        lines.append(f"- 全文核心主旨：{brief['summary']}")

    abbr_items: list[str] = []
    for item in brief.get("abbreviations") or []:
        abbr_items.append(f"{item['abbr']}（{item['meaning']}）")
    for item in short_terms:
        abbr_items.append(f"{item['source']} -> {item['target']}")
    if abbr_items:
        lines.append("- 核心缩写与短术语参考：" + "；".join(abbr_items))

    lines.extend([
        "翻译硬性约束：",
        "1. 严格保留原文中的所有占位符（如 {v0}、{v1} 等公式占位符）以及 <style ...>...</style> 富文本标签，不可遗漏、改写或破坏配对。",
        "2. 模型名、数据集名、基准名称、代码标识、人名及学界惯用缩写保持英文原样，不要强行意译。",
        "3. 若当前段落附带术语提示，优先严格遵循指定译名；全文保持术语与学术书面语风格一致。",
        "4. 只输出译文内容本身，不要添加任何解释、注释或多余标记。",
    ])
    system_context = "\n".join(lines)

    csv_text = ""
    if hyperscan_terms:
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=["source", "target", "tgt_lng"], lineterminator="\n")
        writer.writeheader()
        for item in hyperscan_terms:
            writer.writerow({"source": item["source"], "target": item["target"], "tgt_lng": lang_out})
        csv_text = buf.getvalue()

    return system_context, csv_text, hyperscan_terms


def _call_prepass_llm(settings, messages: list[dict[str, str]]) -> str:
    engine = settings.translate_engine_settings
    timeout = float(engine.openai_timeout) if getattr(engine, "openai_timeout", None) else PREPASS_TIMEOUT
    timeout = max(25.0, min(timeout, 90.0))
    client = openai.OpenAI(
        base_url=engine.openai_base_url,
        api_key=engine.openai_api_key,
        timeout=timeout,
        http_client=httpx.Client(timeout=timeout),
    )
    options: dict = {}
    if getattr(engine, "openai_send_temprature", False) and getattr(engine, "openai_temperature", None):
        try:
            options["temperature"] = min(0.3, float(engine.openai_temperature))
        except (TypeError, ValueError):
            pass
    else:
        options["temperature"] = 0.2
    extra_body = getattr(engine, "_openai_extra_body", None)
    if extra_body:
        options["extra_body"] = extra_body
    if getattr(engine, "openai_enable_json_mode", False):
        options["response_format"] = {"type": "json_object"}
    try:
        response = client.chat.completions.create(
            model=engine.openai_model,
            messages=messages,
            **options,
        )
        return (response.choices[0].message.content or "").strip()
    finally:
        client.close()


def prepare(
    pdf_path: str | Path,
    settings,
    output_dir: str | Path,
    *,
    max_page: int | None = None,
) -> dict | None:
    """Run Stage 1 global pre-reading and write reusable context artifacts into output_dir.

    Returns a dict with paths (`system_context_file`, `glossary_file`, `brief_file`,
    `term_count`) on success, or None if skipped / gracefully degraded.
    Auth / endpoint configuration errors (401/403/404/connection) are re-raised so
    engine_entry can report actionable startup errors immediately.
    """
    engine = getattr(settings, "translate_engine_settings", None)
    if not engine or getattr(engine, "translate_engine_type", None) != "OpenAI":
        return None

    sample = extract_document_sample(pdf_path, max_page=max_page)
    if len(sample) < 80:
        return None

    lang_out = getattr(getattr(settings, "translation", None), "lang_out", "zh") or "zh"
    messages = _build_prepass_messages(sample, lang_out)
    try:
        raw = _call_prepass_llm(settings, messages)
    except openai.APIStatusError as exc:
        if exc.status_code in (401, 403, 404):
            raise
        print(f"[context] 预读阶段返回 HTTP {exc.status_code}，已降级为常规翻译", flush=True)
        return None
    except openai.APIConnectionError:
        raise
    except Exception as exc:
        print(f"[context] 预读阶段异常（{type(exc).__name__}），已降级为常规翻译", flush=True)
        return None

    brief = parse_brief_response(raw)
    if not brief:
        print("[context] 预读输出无法解析为有效结构化语境，已降级为常规翻译", flush=True)
        return None

    system_context, csv_text, hyperscan_terms = build_artifacts(brief, lang_out)
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)

    brief_file = out / "lithub-document-brief.json"
    brief_file.write_text(json.dumps(brief, ensure_ascii=False, indent=2), encoding="utf-8")

    context_file = out / "lithub-system-context.txt"
    context_file.write_text(system_context, encoding="utf-8")

    glossary_file = None
    if csv_text:
        glossary_file = out / "lithub-context-glossary.csv"
        glossary_file.write_text(csv_text, encoding="utf-8")

    return {
        "brief": brief,
        "brief_file": str(brief_file),
        "system_context": system_context,
        "system_context_file": str(context_file),
        "glossary_file": str(glossary_file) if glossary_file else None,
        "term_count": len(hyperscan_terms),
    }


def load_system_context_from_env() -> str:
    path = os.environ.get(SYSTEM_CONTEXT_ENV)
    if not path:
        return ""
    try:
        return Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def inject_system_message(messages, system_context: str):
    """Prepend a stable system message without mutating the caller's list."""
    if not system_context or not isinstance(messages, list):
        return messages
    if messages and isinstance(messages[0], dict) and messages[0].get("role") == "system":
        existing = str(messages[0].get("content") or "").strip()
        if system_context in existing:
            return messages
        merged = f"{system_context}\n\n{existing}" if existing else system_context
        return [{"role": "system", "content": merged}, *messages[1:]]
    return [{"role": "system", "content": system_context}, *messages]


def attach_system_context(translator, system_context: str):
    """Attach the fixed document system prompt to an OpenAITranslator instance.

    Wrapping `client.chat.completions.create` preserves upstream retry decorators,
    token/cache_hit_prompt counters, JSON mode, extra_body, and CoT stripping.
    """
    if not system_context or translator is None:
        return translator
    if getattr(translator, "_lithub_context_attached", False):
        return translator
    client = getattr(translator, "client", None)
    completions = getattr(getattr(client, "chat", None), "completions", None)
    orig_create = getattr(completions, "create", None)
    if not callable(orig_create):
        return translator

    def wrapped_create(*args, **kwargs):
        if "messages" in kwargs and kwargs["messages"] is not None:
            kwargs = {**kwargs, "messages": inject_system_message(kwargs["messages"], system_context)}
        return orig_create(*args, **kwargs)

    completions.create = wrapped_create
    translator._lithub_context_attached = True
    if hasattr(translator, "add_cache_impact_parameters"):
        digest = hashlib.sha256(system_context.encode("utf-8")).hexdigest()[:16]
        translator.add_cache_impact_parameters("lithub_context", digest)
    return translator
