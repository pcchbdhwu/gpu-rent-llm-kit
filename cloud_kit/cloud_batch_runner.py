#!/usr/bin/env python3
"""
Universal Zero-Dependency Cloud Batch Extractor & Watchdog Runner
Target Path: cloud_kit/cloud_batch_runner.py
Runtime:     Python 3.10+ Standard Library ONLY (zero pip dependencies!)

Capabilities:
  1. Dual Input Modes (--input-mode {auto,x_cluster,long_doc}):
     - x_cluster: Accepts exported X OSINT cluster task-packs (.jsonl file or directory of .jsonl shards),
       supporting full multi-post B-line clusters, pre-rendered prompt packs, raw post JSONL, and inline base64/file images.
     - long_doc:  Accepts a folder (or single file) of long TXT/MD reports (e.g. 300-page RAND reports;
       also extracts .pdf via system `pdftotext` if installed) with section/paragraph-aware 1,400-1,800 token
       sliding-window chunking (220-token overlap) + zero-token replayable running DocumentEntityMemory
       (<=24 canonical entities + <=8 recent global subevents) + report-level graph reduction.
  2. Strict GBNF Structured Output + Post-Parse JSON Schema & Domain Hygiene:
     - Enforces llama-server native GBNF `response_format: {type: "json_schema", strict: true}`
       with `chat_template_kwargs: {enable_thinking: false}` over a proxy-bypassing localhost HTTP client.
     - Validates every response against the active JSON Schema in stdlib Python + applies deterministic
       PLA/CCG vs Foreign hull hygiene and 3-tier recovery (normal -> concise retry -> long_doc half-split).
  3. Crash-Safe Resume & Corrupted Partial Trailing Line Stripping:
     - Physically strips half-written/corrupted trailing bytes on resume (`truncate` + `fsync`), archiving
       any stripped fragment to `<output>.corrupt_tail.bak`, and replays `DocumentEntityMemory` in <10 ms.
  4. Active llama-server Watchdog + 1-Token GBNF Canary Auto-Restart:
     - Verifies `/health` + `/v1/models` + 1-token GBNF inference canary; if wedged or crashed, reaps the
       server process group to free GPU VRAM and auto-restarts `llama-server` via `launch_llama_server.sh`.
  5. AutoDL Cost Control (`--auto-shutdown` + Deadman Stall Watchdog):
     - Flushes/fsyncs all JSONL outputs + zero-residual accounting ledger (`residual == 0`), stops server,
       waits a configurable grace countdown, and runs `shutdown -h now` on Linux/AutoDL.
"""
from __future__ import annotations

import argparse
import base64
import copy
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import math
import mimetypes
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any

# Import the sibling without creating a cache file during a read-only run.
_previous_bytecode_setting = sys.dont_write_bytecode
sys.dont_write_bytecode = True
try:
    import gpu_kit_x_contract as _x_contract
except ModuleNotFoundError as exc:
    if exc.name != "gpu_kit_x_contract":
        raise
    _x_contract = None
finally:
    sys.dont_write_bytecode = _previous_bytecode_setting

RUNNER_VERSION = "cloud_batch_runner_v1.0.0"
SCHEMA_RECORD_TAG = "gpu_kit_event_logic_extraction_v1"

ALLOWED_SIDES = ("PLA", "CCG", "FOREIGN", "GEO")
ALLOWED_ENTITY_TYPES = ("hull", "equip", "unit", "geo", "org", "foreign_vessel", "other")
ALLOWED_LOGIC_RELS = (
    "CAUSES",
    "TRIGGERS_RESPONSE",
    "PRECEDES",
    "ESCALATES",
    "SUPPORTS",
    "CORROBORATES",
)
ALLOWED_MODALITIES = (
    "OBSERVED_EVENT",
    "DOCTRINAL_CAPABILITY",
    "HYPOTHETICAL_SCENARIO",
    "UNVERIFIED_CLAIM",
)

# Bypass any HTTP_PROXY / HTTPS_PROXY injected by AutoDL /etc/network_turbo when calling 127.0.0.1
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")

_FOREIGN_PREFIX_RE = re.compile(
    r"\b(?:USS|USNS|USCGC|BRP|PCG|MRRV|JS|JCG|DDG|DDH|CVN|LHD|LHA|SSN|SSBN|ROCS|ROCN|HMS|HMAS|HMCS|INS|KD|RSS|HTMS|KRI)\b",
    re.IGNORECASE,
)
_SHIP_CLASS_ONLY_RE = re.compile(
    r"^(?:type[\s\-]*)?(?:001a?|002|003|051[bc]?|052[bcdl]?|053h?\d*[A-Za-z]?|054[ab]?|055|056a?|071|075|076|091|092|093[abg]?|094[a]?|901|903a?)$",
    re.IGNORECASE,
)
_YEAR_ONLY_RE = re.compile(r"^(?:19\d{2}|20\d{2})$")

# ------------------------------------------------------------------------------
# 1. Default Unified GBNF JSON Schema & System Prompts
# ------------------------------------------------------------------------------

DEFAULT_UNIFIED_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "canonical_event_title_zh": {"type": "string", "maxLength": 120},
        "event_summary_zh": {"type": "string", "maxLength": 240},
        "epistemic_modality": {"type": "string", "enum": list(ALLOWED_MODALITIES)},
        "pla_ccg_hulls": {"type": "array", "maxItems": 12, "items": {"type": "string"}},
        "foreign_vessels": {"type": "array", "maxItems": 12, "items": {"type": "string"}},
        "entities": {
            "type": "array",
            "maxItems": 10,
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "entity_type": {"type": "string", "enum": list(ALLOWED_ENTITY_TYPES)},
                    "side": {"type": "string", "enum": list(ALLOWED_SIDES)},
                },
                "required": ["name", "entity_type", "side"],
                "additionalProperties": False,
            },
        },
        "kg_triples": {
            "type": "array",
            "maxItems": 8,
            "items": {
                "type": "object",
                "properties": {
                    "head": {"type": "string"},
                    "relation": {"type": "string"},
                    "tail": {"type": "string"},
                    "confidence": {"type": "number"},
                    "evidence_post_id": {"type": "string"},
                },
                "required": ["head", "relation", "tail", "confidence", "evidence_post_id"],
                "additionalProperties": False,
            },
        },
        "subevents": {
            "type": "array",
            "maxItems": 5,
            "items": {
                "type": "object",
                "properties": {
                    "sub_id": {"type": "string"},
                    "time_norm": {"type": "string"},
                    "trigger": {"type": "string"},
                    "actor": {"type": "string"},
                    "target": {"type": "string"},
                    "location": {"type": "string"},
                    "event_type": {"type": "string"},
                    "source_post_id": {"type": "string"},
                    "quote_anchor": {"type": "string"},
                },
                "required": [
                    "sub_id",
                    "time_norm",
                    "trigger",
                    "actor",
                    "target",
                    "location",
                    "event_type",
                    "source_post_id",
                    "quote_anchor",
                ],
                "additionalProperties": False,
            },
        },
        "event_logic_edges": {
            "type": "array",
            "maxItems": 6,
            "items": {
                "type": "object",
                "properties": {
                    "src": {"type": "string"},
                    "rel": {"type": "string", "enum": list(ALLOWED_LOGIC_RELS)},
                    "dst": {"type": "string"},
                    "confidence": {"type": "number"},
                    "evidence_post_id": {"type": "string"},
                },
                "required": ["src", "rel", "dst", "confidence", "evidence_post_id"],
                "additionalProperties": False,
            },
        },
    },
    "required": [
        "canonical_event_title_zh",
        "event_summary_zh",
        "epistemic_modality",
        "pla_ccg_hulls",
        "foreign_vessels",
        "entities",
        "kg_triples",
        "subevents",
        "event_logic_edges",
    ],
    "additionalProperties": False,
}

SYSTEM_PROMPT_UNIFIED = (
    "从提供的资料抽取可由原文支持的事件、实体和因果关系。输出单个符合 JSON Schema 的对象。"
    "简明填写中文摘要，对推测与未验证说法标注相应认识论模态。"
    "无相关内容时使用空数组。引用只摘录原文短语。"
    "跨窗口引用使用附带的全局编号，禁止编造来源或编号。"
)

_RETRY_HINT_BY_MODE = {
    "x_cluster": (
        "\n【防截断精简重试】上次输出超长导致 JSON 未闭合。本次必须压缩："
        "event_summary_zh<=80字，entities<=8，kg_triples<=6，subevents<=4，event_logic_edges<=5，quote_anchor<=20字。"
    ),
    "long_doc": (
        "\n【防截断精简重试】上次输出超长导致 JSON 未闭合。本次仅抽取当前窗口最核心实体与因果链："
        "event_summary_zh<=100字，entities<=10，kg_triples<=6，subevents<=4，event_logic_edges<=6，所有字符串<=40字。"
    ),
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def log_info(msg: str) -> None:
    print(f"[{utc_now_iso()}] [INFO]  {msg}", flush=True)


def log_warn(msg: str) -> None:
    print(f"[{utc_now_iso()}] [WARN]  {msg}", file=sys.stderr, flush=True)


def log_err(msg: str) -> None:
    print(f"[{utc_now_iso()}] [ERROR] {msg}", file=sys.stderr, flush=True)


def sanitize_utf8(text: str) -> str:
    return _SURROGATE_RE.sub("", text or "")


def normalize_key(text: str) -> str:
    return re.sub(r"\s+", "", (text or "").strip()).lower()


def atomic_write_json(path: pathlib.Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    payload = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    with tmp.open("wb") as fh:
        fh.write(payload)
        fh.flush()
        os.fsync(fh.fileno())
    tmp.replace(path)


def append_jsonl_fsync(path: pathlib.Path, record: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=False) + "\n"
    with path.open("a", encoding="utf-8", errors="backslashreplace", newline="\n") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())


# ------------------------------------------------------------------------------
# 2. Data Structures & Zero-Dependency JSON Schema Validator
# ------------------------------------------------------------------------------

@dataclass(slots=True)
class ExtractionUnit:
    mode: str                     # "x_cluster" | "long_doc"
    corpus_type: str              # "X_OSINT" | "RAND_ANALYTICAL"
    unit_id: str
    parent_id: str
    chunk_idx: int
    section_path: str
    page_range: str
    occurred_date: str
    default_event_type: str
    valid_evidence_refs: set[str]
    prompt_body: str
    raw_context_text: str
    chunk_text_for_split: str = ""
    custom_system_prompt: str | None = None
    custom_messages: list[dict[str, Any]] | None = None
    custom_schema: dict[str, Any] | None = None
    image_data_urls: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)
    task_key: str | None = None


class PackManifestError(ValueError):
    pass


@dataclass(frozen=True, slots=True)
class PackManifest:
    pack_id: str
    model_files_sha256: list[str]
    extraction_contract_sha256: str

    @classmethod
    def load(cls, path: pathlib.Path) -> PackManifest:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise PackManifestError(f"Pack manifest must be a JSON object: {path}")
        pack_id = data.get("pack_id")
        model_files_sha256 = data.get("model_files_sha256")
        contract_sha256 = data.get("extraction_contract_sha256")
        if not all(isinstance(value, str) and value.strip() for value in (pack_id, contract_sha256)):
            raise PackManifestError(f"Pack manifest requires non-empty pack_id and extraction_contract_sha256: {path}")
        if (
            not isinstance(model_files_sha256, list)
            or len(model_files_sha256) != 3
            or any(
                not isinstance(digest, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", digest)
                for digest in model_files_sha256
            )
        ):
            raise PackManifestError(
                f"Pack manifest model_files_sha256 must be a list of three hex SHA-256 strings: {path}"
            )
        return cls(pack_id, model_files_sha256, contract_sha256)

    def row_identity(self, task_key: str | None) -> dict[str, Any]:
        return {
            "pack_id": self.pack_id,
            "task_key": task_key,
            "model_files_sha256": self.model_files_sha256,
            "extraction_contract_sha256": self.extraction_contract_sha256,
        }

    def task_key(self, cluster: dict[str, Any]) -> str:
        compute_task_key = getattr(_x_contract, "compute_task_key", None)
        if compute_task_key is not None:
            return compute_task_key(
                cluster,
                model_files_sha256=self.model_files_sha256,
                extraction_contract_sha256=self.extraction_contract_sha256,
            )
        canonical = json.dumps(
            {
                "cluster": cluster,
                "model_files_sha256": self.model_files_sha256,
                "extraction_contract_sha256": self.extraction_contract_sha256,
            },
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass(slots=True)
class ChunkerConfig:
    min_tokens: int = 1400
    target_tokens: int = 1600
    max_tokens: int = 1800
    overlap_tokens: int = 220
    min_tail_merge_tokens: int = 420
    major_section_flush_tokens: int = 1100


@dataclass(slots=True)
class DocBlock:
    kind: str           # "heading" | "paragraph" | "table" | "list_block"
    text: str
    tokens: int
    section_path: str
    heading_level: int
    page_start: int
    page_end: int


def validate_json_against_schema(instance: Any, schema: dict[str, Any], path: str = "$") -> None:
    """Zero-dependency recursive JSON Schema subset validator (types, required, enum, additionalProperties)."""
    if not isinstance(schema, dict):
        return
    expected_type = schema.get("type")
    if expected_type is not None:
        allowed_types = [expected_type] if isinstance(expected_type, str) else list(expected_type)
        type_ok = False
        for t in allowed_types:
            tl = str(t).lower()
            if tl == "object" and isinstance(instance, dict):
                type_ok = True
            elif tl == "array" and isinstance(instance, list):
                type_ok = True
            elif tl == "string" and isinstance(instance, str):
                type_ok = True
            elif tl == "number" and isinstance(instance, (int, float)) and not isinstance(instance, bool):
                type_ok = True
            elif tl == "integer" and isinstance(instance, int) and not isinstance(instance, bool):
                type_ok = True
            elif tl == "boolean" and isinstance(instance, bool):
                type_ok = True
            elif tl == "null" and instance is None:
                type_ok = True
        if not type_ok:
            raise ValueError(f"SCHEMA_TYPE_MISMATCH at {path}: expected {allowed_types}, got {type(instance).__name__}")

    if "enum" in schema and isinstance(schema["enum"], list):
        if instance not in schema["enum"]:
            raise ValueError(f"SCHEMA_ENUM_MISMATCH at {path}: {instance!r} not in {schema['enum']}")

    if isinstance(instance, dict):
        req = schema.get("required")
        if isinstance(req, list):
            for k in req:
                if k not in instance:
                    raise ValueError(f"SCHEMA_MISSING_REQUIRED at {path}: missing {k!r}")
        props = schema.get("properties")
        if isinstance(props, dict):
            if schema.get("additionalProperties") is False:
                extra = [k for k in instance if k not in props]
                if extra:
                    raise ValueError(f"SCHEMA_ADDITIONAL_PROPERTIES at {path}: {extra}")
            for k, v in instance.items():
                if k in props and isinstance(props[k], dict):
                    validate_json_against_schema(v, props[k], f"{path}.{k}")
    elif isinstance(instance, list):
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(instance):
                validate_json_against_schema(item, item_schema, f"{path}[{idx}]")


# ------------------------------------------------------------------------------
# 3. Section/Paragraph-Aware Sliding-Window Chunker & Running Entity Memory
# ------------------------------------------------------------------------------

_CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9_\-/]*")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？.!?])\s+|\n+")
_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_NUM_HEADING_RE = re.compile(
    r"^(?:(?:Chapter|CHAPTER|Section|SECTION|Part|PART)\s+[A-Z0-9IVX]+[:.\s]+.*|"
    r"(?:\d+(?:\.\d+){0,3})\s+[A-Z\u4e00-\u9fff][^\n]{2,90}|"
    r"第[一二三四五六七八九十百\d]+[章节条款篇]\s*[^\n]{1,60})$"
)
_ALLCAPS_HEADING_RE = re.compile(r"^[A-Z][A-Z0-9\s,&:\-/]{3,75}$")
_HYPHEN_WRAP_RE = re.compile(r"([A-Za-z])-\n([a-z])")
_STANDALONE_PAGE_NUM_RE = re.compile(r"^\s*(?:page\s*)?\d{1,4}\s*$", re.IGNORECASE)


def estimate_tokens(text: str) -> int:
    """Zero-dependency bilingual token estimator calibrated for Qwen4 BPE."""
    if not text:
        return 0
    cjk = len(_CJK_CHAR_RE.findall(text))
    words = len(_ASCII_WORD_RE.findall(text))
    rem = max(0, len(text) - cjk - words * 5)
    return max(1, int(cjk * 1.15 + words * 1.35 + rem * 0.30))


def load_document_pages(path: pathlib.Path) -> list[tuple[int, str]]:
    """Load TXT/MD natively (or PDF via system `pdftotext` if available) into (page_no, text) tuples."""
    ext = path.suffix.lower()
    if ext == ".pdf":
        pdftotext_bin = shutil.which("pdftotext")
        if not pdftotext_bin:
            raise RuntimeError(
                f"PDF file '{path}' encountered in zero-dependency mode, and system 'pdftotext' (poppler-utils) "
                "is not installed. Install via `apt-get install -y poppler-utils` or pre-convert to .md/.txt."
            )
        proc = subprocess.run(
            [pdftotext_bin, "-layout", str(path), "-"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
            check=True,
        )
        raw_pages = proc.stdout.split("\f")
        pages = [(idx + 1, p) for idx, p in enumerate(raw_pages) if p.strip()]
        return pages or [(1, proc.stdout)]

    raw = path.read_text(encoding="utf-8", errors="replace")
    if "\f" in raw:
        pages = [(idx + 1, p) for idx, p in enumerate(raw.split("\f")) if p.strip()]
        if pages:
            return pages
    # Synthesize ~3,200-char virtual page markers for long .txt/.md without form-feeds
    lines = raw.splitlines()
    pages = []
    buf: list[str] = []
    chars = 0
    pno = 1
    for ln in lines:
        buf.append(ln)
        chars += len(ln) + 1
        if chars >= 3200 and not ln.strip():
            pages.append((pno, "\n".join(buf)))
            pno += 1
            buf = []
            chars = 0
    if buf:
        pages.append((pno, "\n".join(buf)))
    return pages or [(1, raw)]


def clean_and_parse_blocks(pages: list[tuple[int, str]]) -> list[DocBlock]:
    edge_counts: dict[str, int] = {}
    if len(pages) >= 4:
        for _, ptxt in pages:
            non_empty = [ln.strip() for ln in ptxt.splitlines() if ln.strip()]
            for edge in non_empty[:2] + non_empty[-2:]:
                if len(edge) <= 120 and not edge.startswith("#"):
                    edge_counts[edge] = edge_counts.get(edge, 0) + 1
    boiler = {k for k, v in edge_counts.items() if v >= max(3, int(len(pages) * 0.30))}

    blocks: list[DocBlock] = []
    sec_stack: list[tuple[int, str]] = []

    def current_section() -> str:
        return " > ".join(t for _, t in sec_stack) if sec_stack else "Document Root"

    for pnum, raw_txt in pages:
        cleaned_lines = []
        for ln in raw_txt.splitlines():
            s = ln.strip()
            if s in boiler or _STANDALONE_PAGE_NUM_RE.match(s):
                continue
            cleaned_lines.append(ln.rstrip())
        page_txt = _HYPHEN_WRAP_RE.sub(r"\1\2", "\n".join(cleaned_lines))

        for para in re.split(r"\n{2,}", page_txt):
            p = para.strip()
            if not p:
                continue
            lines_in_p = p.splitlines()
            first_line = lines_in_p[0].strip()

            m_md = _MD_HEADING_RE.match(first_line)
            if m_md and len(lines_in_p) == 1:
                lvl = len(m_md.group(1))
                title = m_md.group(2).strip()
                sec_stack = [x for x in sec_stack if x[0] < lvl] + [(lvl, title)]
                blocks.append(DocBlock("heading", p, estimate_tokens(p), current_section(), lvl, pnum, pnum))
                continue

            if len(lines_in_p) == 1 and len(first_line) <= 100 and (
                _NUM_HEADING_RE.match(first_line) or _ALLCAPS_HEADING_RE.match(first_line)
            ):
                lvl = 1 if (
                    first_line.lower().startswith(("chapter", "part", "第"))
                    or _ALLCAPS_HEADING_RE.match(first_line)
                ) else min(4, first_line.count(".") + 1)
                sec_stack = [x for x in sec_stack if x[0] < lvl] + [(lvl, first_line)]
                blocks.append(DocBlock("heading", first_line, estimate_tokens(first_line), current_section(), lvl, pnum, pnum))
                continue

            # If a markdown heading is immediately followed by body lines without blank line, split heading cleanly
            if m_md and len(lines_in_p) > 1:
                lvl = len(m_md.group(1))
                title = m_md.group(2).strip()
                sec_stack = [x for x in sec_stack if x[0] < lvl] + [(lvl, title)]
                blocks.append(DocBlock("heading", first_line, estimate_tokens(first_line), current_section(), lvl, pnum, pnum))
                rest = "\n".join(lines_in_p[1:]).strip()
                if rest:
                    kind_r = "table" if ("|" in rest and rest.count("|") >= 4) else "paragraph"
                    blocks.append(DocBlock(kind_r, rest, estimate_tokens(rest), current_section(), 0, pnum, pnum))
                continue

            kind = (
                "table"
                if ("|" in p and p.count("|") >= 4)
                else ("list_block" if re.match(r"^(?:[-*•]|\d+\.)\s+", first_line) else "paragraph")
            )
            blocks.append(DocBlock(kind, p, estimate_tokens(p), current_section(), 0, pnum, pnum))
    return blocks


def split_oversized_block(blk: DocBlock, max_toks: int) -> list[DocBlock]:
    if blk.tokens <= max_toks:
        return [blk]
    sents = [s.strip() for s in _SENTENCE_SPLIT_RE.split(blk.text) if s.strip()]
    if not sents:
        return [blk]
    out: list[DocBlock] = []
    cur: list[str] = []
    cur_toks = 0
    for sent in sents:
        st = estimate_tokens(sent)
        if st > max_toks:
            # Hard character-safe fallback on spaces/clauses if a single sentence is gigantic
            if cur:
                txt = " ".join(cur)
                out.append(DocBlock(blk.kind, txt, estimate_tokens(txt), blk.section_path, 0, blk.page_start, blk.page_end))
                cur, cur_toks = [], 0
            step = max(400, int(len(sent) * (max_toks / max(1, st))))
            for pos in range(0, len(sent), step):
                frag = sent[pos : pos + step].strip()
                if frag:
                    out.append(DocBlock(blk.kind, frag, estimate_tokens(frag), blk.section_path, 0, blk.page_start, blk.page_end))
            continue
        if cur and cur_toks + st > max_toks:
            txt = " ".join(cur)
            out.append(DocBlock(blk.kind, txt, estimate_tokens(txt), blk.section_path, 0, blk.page_start, blk.page_end))
            cur, cur_toks = [sent], st
        else:
            cur.append(sent)
            cur_toks += st
    if cur:
        txt = " ".join(cur)
        out.append(DocBlock(blk.kind, txt, estimate_tokens(txt), blk.section_path, 0, blk.page_start, blk.page_end))
    return out


def chunk_long_document(
    path: pathlib.Path,
    *,
    doc_id: str | None = None,
    cfg: ChunkerConfig = ChunkerConfig(),
) -> list[dict[str, Any]]:
    """Convert MD/TXT/PDF into paragraph-aware 1,400-1,800 tok sliding windows with 220-tok overlap."""
    did = doc_id or re.sub(r"[^A-Za-z0-9_\-\u4e00-\u9fff]+", "_", path.stem).strip("_")[:64] or "doc"
    pages = load_document_pages(path)
    raw_blocks = clean_and_parse_blocks(pages)

    blocks: list[DocBlock] = []
    for blk in raw_blocks:
        blocks.extend(split_oversized_block(blk, cfg.target_tokens))

    if not blocks:
        return []

    windows: list[list[DocBlock]] = []
    cur: list[DocBlock] = []
    cur_toks = 0

    def trailing_overlap(buf: list[DocBlock]) -> list[DocBlock]:
        if cfg.overlap_tokens <= 0:
            return []
        ov: list[DocBlock] = []
        toks = 0
        for b in reversed(buf):
            if b.kind == "heading":
                continue
            if toks + b.tokens <= cfg.overlap_tokens or not ov:
                if b.tokens <= max(cfg.overlap_tokens * 2, 320):
                    ov.insert(0, b)
                    toks += b.tokens
                else:
                    sents = [s.strip() for s in _SENTENCE_SPLIT_RE.split(b.text) if s.strip()]
                    tail_sents: list[str] = []
                    t_sum = 0
                    for s in reversed(sents):
                        st = estimate_tokens(s)
                        if t_sum + st > cfg.overlap_tokens and tail_sents:
                            break
                        tail_sents.insert(0, s)
                        t_sum += st
                    ov_txt = " ".join(tail_sents)
                    if ov_txt:
                        ov.insert(
                            0,
                            DocBlock(b.kind, ov_txt, estimate_tokens(ov_txt), b.section_path, 0, b.page_start, b.page_end),
                        )
                    break
            if toks >= cfg.overlap_tokens:
                break
        return ov

    for blk in blocks:
        if blk.kind == "heading" and blk.heading_level <= 2 and cur_toks >= cfg.major_section_flush_tokens:
            windows.append(cur)
            cur = [blk]
            cur_toks = blk.tokens
            continue

        if cur and cur_toks + blk.tokens > cfg.max_tokens:
            windows.append(cur)
            ov = trailing_overlap(cur)
            cur = ov + [blk]
            cur_toks = sum(x.tokens for x in cur)
        else:
            cur.append(blk)
            cur_toks += blk.tokens

    if cur:
        if windows and cur_toks < cfg.min_tail_merge_tokens:
            prev_toks = sum(x.tokens for x in windows[-1])
            if prev_toks + cur_toks <= cfg.max_tokens + 150:
                windows[-1].extend(cur)
            else:
                windows.append(cur)
        else:
            windows.append(cur)

    chunks: list[dict[str, Any]] = []
    for idx, win in enumerate(windows):
        text = "\n\n".join(b.text for b in win).strip()
        if not text:
            continue
        p_start = min(b.page_start for b in win)
        p_end = max(b.page_end for b in win)
        sec = next((b.section_path for b in reversed(win) if b.section_path), "Document Root")
        h8 = hashlib.sha256(text.encode("utf-8")).hexdigest()[:8]
        chunks.append(
            {
                "doc_id": did,
                "chunk_idx": idx,
                "unit_id": f"{did}::c{idx:04d}::{h8}",
                "section_path": sec,
                "page_range": f"p.{p_start}-{p_end}" if p_start != p_end else f"p.{p_start}",
                "tokens_est": estimate_tokens(text),
                "text": text,
                "source_file": str(path),
            }
        )
    return chunks


class DocumentEntityMemory:
    """Bounded running entity & recent subevent memory across report chunks (zero-token replayable)."""

    def __init__(self, max_entities: int = 24, max_subevents: int = 8) -> None:
        self.max_entities = max_entities
        self.max_subevents = max_subevents
        self.entities: dict[str, dict[str, Any]] = {}
        self.recent_subevents: list[dict[str, Any]] = []
        self.seen_sub_ids: set[str] = set()

    def update(self, chunk_idx: int, section_path: str, result_obj: dict[str, Any]) -> None:
        for ent in result_obj.get("entities") or []:
            if not isinstance(ent, dict):
                continue
            name = str(ent.get("name") or "").strip()
            if not name:
                continue
            key = str(ent.get("canonical_uri") or normalize_key(name))
            if not key:
                continue
            slot = self.entities.get(key)
            if slot is None:
                self.entities[key] = {
                    "canonical_name": name,
                    "canonical_uri": str(ent.get("canonical_uri") or ""),
                    "entity_type": str(ent.get("entity_type") or "other"),
                    "side": str(ent.get("side") or "FOREIGN"),
                    "aliases": {name},
                    "mentions": 1,
                    "last_chunk": chunk_idx,
                }
            else:
                slot["mentions"] += 1
                slot["last_chunk"] = chunk_idx
                if len(slot["aliases"]) < 5:
                    slot["aliases"].add(name)
                if not slot["canonical_uri"] and ent.get("canonical_uri"):
                    slot["canonical_uri"] = str(ent["canonical_uri"])

        for se in result_obj.get("subevents") or []:
            if not isinstance(se, dict):
                continue
            local_sid = str(se.get("sub_id") or "").strip()
            if not local_sid:
                continue
            global_sid = local_sid if re.match(r"^c\d{4}_", local_sid) else f"c{chunk_idx:04d}_{local_sid}"
            if global_sid in self.seen_sub_ids:
                continue
            self.seen_sub_ids.add(global_sid)
            self.recent_subevents.append(
                {
                    "global_sub_id": global_sid,
                    "time_norm": str(se.get("time_norm") or ""),
                    "actor": str(se.get("actor") or ""),
                    "trigger": str(se.get("trigger") or ""),
                    "target": str(se.get("target") or ""),
                    "location": str(se.get("location") or ""),
                    "section": section_path,
                }
            )
        if len(self.recent_subevents) > self.max_subevents:
            self.recent_subevents = self.recent_subevents[-self.max_subevents :]

    def render_header(self, current_chunk_idx: int) -> str:
        if not self.entities and not self.recent_subevents:
            return ""
        ranked = sorted(
            self.entities.values(),
            key=lambda e: (
                0.35 * min(int(e["mentions"]), 10)
                + (0.5 if e["canonical_uri"] else 0.0)
                - 0.08 * max(0, current_chunk_idx - int(e["last_chunk"]))
            ),
            reverse=True,
        )[: self.max_entities]

        lines = ["【跨页实体与事件记忆 (Entity & Subevent Memory · 仅用于共指消解与跨页因果连接，无新动作勿重复抽取)】"]
        if ranked:
            lines.append("- [E_ENT] 前序规范实体:")
            for e in ranked:
                aliases = ", ".join(sorted(a for a in e["aliases"] if a != e["canonical_name"])[:4])
                uri_part = f" | uri={e['canonical_uri']}" if e["canonical_uri"] else ""
                al_part = f" | aliases=[{aliases}]" if aliases else ""
                lines.append(
                    f"  * {e['canonical_name']}{uri_part} | side={e['side']} | type={e['entity_type']}{al_part}"
                )
        if self.recent_subevents:
            lines.append("- [E_SUB] 前序关键子事件 (可在 event_logic_edges.src 中直接引用其全局 sub_id):")
            for s in self.recent_subevents:
                lines.append(
                    f"  * {s['global_sub_id']} | time={s['time_norm']} | actor={s['actor']} "
                    f"| trigger={s['trigger']} | target={s['target']} | loc={s['location']}"
                )
        return "\n".join(lines) + "\n\n"


# ------------------------------------------------------------------------------
# 4. Input Adapters: Exported X Cluster Task-Packs (.jsonl) & Long-Doc Folders
# ------------------------------------------------------------------------------

def build_long_doc_prompt_body(
    *,
    doc_id: str,
    chunk_id: str,
    section_path: str,
    page_range: str,
    text: str,
) -> str:
    return (
        f"【报告 ID】: {doc_id} | 【切片 ID】: {chunk_id} | 【页码】: {page_range}\n"
        f"【章节路径】: {section_path}\n"
        f"【正文内容】:\n{text}\n\n"
        f"请抽取本切片的实体、KG三元组(kg_triples)、子事件(subevents)及事理演化边(event_logic_edges，可引用[E_SUB]前序全局sub_id)，"
        f"evidence_post_id 与 source_post_id 统一填写 '{chunk_id}'。"
    )


def _encode_image_to_data_url(img_ref: str, base_dir: pathlib.Path) -> str | None:
    s = (img_ref or "").strip()
    if not s:
        return None
    if s.startswith("data:image/"):
        return s
    p = pathlib.Path(s)
    if not p.is_absolute():
        p = (base_dir / p).resolve()
    if p.is_file():
        mime, _ = mimetypes.guess_type(str(p))
        mime = mime or "image/jpeg"
        b64 = base64.b64encode(p.read_bytes()).decode("ascii")
        return f"data:{mime};base64,{b64}"
    # Treat raw base64 string without prefix as JPEG base64 if plausible
    if len(s) > 128 and re.fullmatch(r"[A-Za-z0-9+/=\s]+", s):
        return f"data:image/jpeg;base64,{re.sub(r'\s+', '', s)}"
    return None


def load_x_cluster_task_packs(
    input_path: pathlib.Path, *, pack: PackManifest | None = None
) -> list[ExtractionUnit]:
    """Load exported X cluster task-pack JSONL file (or directory of .jsonl shards)."""
    files: list[pathlib.Path]
    if input_path.is_file():
        files = [input_path]
    else:
        files = sorted(p for p in input_path.rglob("*.jsonl") if p.is_file())
    if not files:
        raise FileNotFoundError(f"No .jsonl task-pack files found under '{input_path}'")

    units: list[ExtractionUnit] = []
    seen_uids: set[str] = set()

    for fpath in files:
        base_dir = fpath.parent
        with fpath.open("r", encoding="utf-8", errors="replace") as fh:
            for line_no, raw_line in enumerate(fh, start=1):
                s = raw_line.strip()
                if not s:
                    continue
                try:
                    rec = json.loads(s)
                except json.JSONDecodeError as exc:
                    raise ValueError(f"Invalid JSON in input task-pack {fpath}:{line_no}: {exc}") from exc
                if not isinstance(rec, dict):
                    raise ValueError(f"Task-pack record at {fpath}:{line_no} must be a JSON object")

                uid = str(
                    rec.get("unit_id")
                    or rec.get("event_id")
                    or rec.get("cluster_id")
                    or rec.get("task_id")
                    or rec.get("post_key")
                    or rec.get("post_id")
                    or rec.get("id")
                    or f"{fpath.stem}_L{line_no:06d}"
                ).strip()
                if uid in seen_uids:
                    continue
                seen_uids.add(uid)

                parent_id = str(rec.get("parent_id") or rec.get("event_id") or uid).strip()
                occurred_date = str(rec.get("occurred_date") or rec.get("published_at_utc") or "")[:10]
                event_type = str(rec.get("event_type") or "osint_event").strip()
                custom_sys = str(rec["system_prompt"]) if isinstance(rec.get("system_prompt"), str) else None
                custom_schema = rec.get("json_schema") if isinstance(rec.get("json_schema"), dict) else None

                image_urls: list[str] = []
                for img_k in ("image_data_urls", "images", "image_paths"):
                    if isinstance(rec.get(img_k), list):
                        for item in rec[img_k]:
                            u = _encode_image_to_data_url(str(item), base_dir)
                            if u:
                                image_urls.append(u)
                for single_k in ("image_b64", "image_path", "image_data_url"):
                    if isinstance(rec.get(single_k), str):
                        u = _encode_image_to_data_url(rec[single_k], base_dir)
                        if u:
                            image_urls.append(u)

                valid_refs: set[str] = set()
                if isinstance(rec.get("valid_evidence_refs"), list):
                    valid_refs.update(
                        str(ref) for ref in rec["valid_evidence_refs"]
                        if type(ref) in (str, int) and str(ref).strip()
                    )
                post_id = rec.get("post_id") or rec.get("post_key")
                if post_id is not None and str(post_id).strip():
                    valid_refs.add(str(post_id).strip())
                posts = rec["posts"] if isinstance(rec.get("posts"), list) else []
                for post in posts:
                    if isinstance(post, dict):
                        post_id = post.get("post_id") or post.get("id") or post.get("post_key")
                        if post_id is not None and str(post_id).strip():
                            valid_refs.add(str(post_id).strip())

                custom_messages = rec.get("messages") if isinstance(rec.get("messages"), list) else None
                prompt_body = ""
                raw_ctx = ""

                if isinstance(rec.get("prompt_body") or rec.get("user_prompt") or rec.get("prompt"), str):
                    prompt_body = str(rec.get("prompt_body") or rec.get("user_prompt") or rec.get("prompt")).strip()
                    raw_ctx = str(rec.get("raw_context_text") or prompt_body)
                elif posts:
                    post_blocks: list[str] = []
                    for p in posts:
                        if not isinstance(p, dict):
                            continue
                        pid = str(p.get("post_id") or p.get("id") or p.get("post_key") or "").strip()
                        author = str(p.get("author_id") or p.get("author") or "unknown").lstrip("@")
                        tier = str(p.get("source_trust_tier") or p.get("tier") or "U")
                        ptime = str(p.get("published_at_utc") or p.get("created_at") or "")
                        lang = str(p.get("language") or p.get("lang") or "und")
                        ptxt = str(p.get("text") or p.get("raw_text") or "").strip()[:1600]
                        vlm_note = str(p.get("vlm_summary") or p.get("vlm_note") or "").strip()
                        if not vlm_note and (p.get("scene_summary_zh") or p.get("ocr_text")):
                            scn = str(p.get("scene_summary_zh") or "").strip()[:180]
                            ocr = str(p.get("ocr_text") or "").strip()[:300]
                            vlm_note = f"[VLM图像摘要: {scn} | OCR: {ocr}]"
                        vlm_suffix = f"\n{vlm_note}" if vlm_note else ""
                        post_blocks.append(
                            f"[X post | post_id={pid} | author=@{author} | tier={tier} | time={ptime} | lang={lang}]\n"
                            f"{ptxt}{vlm_suffix}"
                        )
                        for p_img_k in ("image_b64", "image_path", "image_data_url"):
                            if isinstance(p.get(p_img_k), str):
                                u = _encode_image_to_data_url(p[p_img_k], base_dir)
                                if u:
                                    image_urls.append(u)
                    raw_ctx = "\n".join(post_blocks)
                    subtype = str(rec.get("event_subtype") or "")
                    geo_uri = str(rec.get("primary_geo_uri") or "")
                    seed_hulls = list(rec.get("seed_hull_uris") or [])[:6]
                    seed_equip = list(rec.get("seed_equip_uris") or [])[:6]
                    prompt_body = (
                        f"【事件簇 ID】: {uid}\n"
                        f"【初步分类/日期】: {event_type} / {subtype} / {occurred_date}\n"
                        f"【种子本体线索】: geo={geo_uri} | hulls={seed_hulls} | equip={seed_equip}\n"
                        "【证据 ID 硬约束】source_post_id、evidence_post_id 和 evidence_post_ids 的每个元素"
                        "只可逐字复制下方 post_id= 后面的真实数字 ID，保留为 JSON 字符串。"
                        "不得用帖子顺序、post_1、虚构 ID；若没有真实证据，省略对应条目。\n"
                        f"【关联多语种X帖子原文与VLM图像摘要】:\n{raw_ctx}"
                    )
                elif custom_messages is not None:
                    raw_ctx = json.dumps(custom_messages, ensure_ascii=False)
                else:
                    txt = str(
                        rec.get("text")
                        or rec.get("raw_text")
                        or rec.get("source_text")
                        or rec.get("content")
                        or ""
                    ).strip()
                    if not txt:
                        raise ValueError(f"Task-pack record {uid} ({fpath}:{line_no}) has neither posts nor text/prompt")
                    pid = str(rec.get("post_id") or rec.get("id") or rec.get("post_key") or "").strip()
                    if pid:
                        valid_refs.add(pid)
                    raw_ctx = txt
                    prompt_body = (
                        f"【事件簇/帖子 ID】: {uid} | 【日期】: {occurred_date}\n"
                        f"【原文 (post_id={pid})】:\n{txt}"
                    )

                if "valid_post_ids" in rec:
                    declared_ids = rec["valid_post_ids"]
                    if not isinstance(declared_ids, list) or any(
                        not isinstance(post_id, str) or not post_id.strip() for post_id in declared_ids
                    ):
                        raise ValueError(f"valid_post_ids must be an array of non-empty strings: {fpath}:{line_no}")
                    valid_refs = set(declared_ids)

                units.append(
                    ExtractionUnit(
                        mode="x_cluster",
                        corpus_type=str(rec.get("corpus_type") or "X_OSINT"),
                        unit_id=uid,
                        parent_id=parent_id,
                        chunk_idx=int(rec.get("chunk_idx") or 0),
                        section_path=str(rec.get("section_path") or ""),
                        page_range=str(rec.get("page_range") or ""),
                        occurred_date=occurred_date,
                        default_event_type=event_type,
                        valid_evidence_refs=valid_refs,
                        prompt_body=prompt_body,
                        raw_context_text=raw_ctx,
                        custom_system_prompt=custom_sys,
                        custom_messages=custom_messages,
                        custom_schema=custom_schema,
                        image_data_urls=image_urls,
                        metadata={"source_pack": str(fpath.name), "source_post_ids": sorted(valid_refs)},
                        task_key=pack.task_key(rec) if pack else None,
                    )
                )
    return units


def load_long_doc_units(
    input_path: pathlib.Path,
    *,
    cfg: ChunkerConfig,
    pack: PackManifest | None = None,
    quiet: bool = False,
) -> list[ExtractionUnit]:
    """Load single .txt/.md/.pdf document or directory of long documents into ordered chunk units."""
    allowed_exts = {".txt", ".md", ".markdown", ".pdf"}
    if input_path.is_file():
        doc_files = [input_path]
    else:
        doc_files = sorted(
            p for p in input_path.rglob("*") if p.is_file() and p.suffix.lower() in allowed_exts
        )
    if not doc_files:
        raise FileNotFoundError(f"No long documents (.txt/.md/.pdf) found under '{input_path}'")

    units: list[ExtractionUnit] = []
    for doc_path in doc_files:
        chunks = chunk_long_document(doc_path, cfg=cfg)
        if not quiet:
            log_info(f"Chunked document '{doc_path.name}' -> {len(chunks)} paragraph-aware windows")
        for ch in chunks:
            units.append(
                ExtractionUnit(
                    mode="long_doc",
                    corpus_type="RAND_ANALYTICAL",
                    unit_id=ch["unit_id"],
                    parent_id=ch["doc_id"],
                    chunk_idx=ch["chunk_idx"],
                    section_path=ch["section_path"],
                    page_range=ch["page_range"],
                    occurred_date="",
                    default_event_type="policy_or_report",
                    valid_evidence_refs={ch["unit_id"], ch["page_range"]},
                    prompt_body=build_long_doc_prompt_body(
                        doc_id=ch["doc_id"],
                        chunk_id=ch["unit_id"],
                        section_path=ch["section_path"],
                        page_range=ch["page_range"],
                        text=ch["text"],
                    ),
                    raw_context_text=ch["text"],
                    chunk_text_for_split=ch["text"],
                    metadata={
                        "source_file": ch["source_file"],
                        "page_range": ch["page_range"],
                        "tokens_est": ch["tokens_est"],
                    },
                    task_key=pack.task_key({
                        "unit_id": ch["unit_id"],
                        "section_path": ch["section_path"],
                        "page_range": ch["page_range"],
                        "text": ch["text"],
                    }) if pack else None,
                )
            )
    return units


# ------------------------------------------------------------------------------
# 5. Checkpoint Tail Sanitizer & Zero-Token Memory Replay
# ------------------------------------------------------------------------------

class CheckpointIdentityError(ValueError):
    pass


def sanitize_and_load_checkpoint(
    out_jsonl: pathlib.Path,
    *,
    retry_errors: bool = False,
    read_only: bool = False,
    pack: PackManifest | None = None,
    task_keys: dict[str, str | None] | None = None,
) -> tuple[set[str], set[str], dict[str, DocumentEntityMemory], dict[str, list[dict[str, Any]]], int]:
    """
    Inspect existing output JSONL byte-for-byte on resume:
      - Outside read-only mode, strips corrupted lines caused by power loss, SIGKILL, or disk crash,
        archiving stripped bytes into `<out_jsonl>.corrupt_tail.bak` and calling `truncate()` + `os.fsync()`.
      - Replays `DocumentEntityMemory` deterministically for all completed `long_doc` chunks.
    Returns: (skip_unit_ids, error_unit_ids, memories_by_doc, ok_records_by_parent, corrupt_bytes)
    """
    ok_ids: set[str] = set()
    err_ids: set[str] = set()
    memories: dict[str, DocumentEntityMemory] = {}
    ok_by_parent: dict[str, list[dict[str, Any]]] = {}

    if not out_jsonl.is_file():
        return ok_ids, err_ids, memories, ok_by_parent, 0

    raw_bytes = out_jsonl.read_bytes()
    if not raw_bytes:
        return ok_ids, err_ids, memories, ok_by_parent, 0

    valid_lines_bytes: list[bytes] = []
    corrupted_fragments: list[bytes] = []
    needs_newline = False
    expected_keys = task_keys if task_keys is not None else {}

    offset = 0
    total_len = len(raw_bytes)
    while offset < total_len:
        nl_pos = raw_bytes.find(b"\n", offset)
        line_end = total_len if nl_pos == -1 else nl_pos + 1
        raw_line = raw_bytes[offset:line_end]
        offset = line_end
        stripped_line = raw_line.strip()
        if not stripped_line:
            continue
        try:
            text_line = stripped_line.decode("utf-8")
            rec = json.loads(text_line)
            if not isinstance(rec, dict):
                raise ValueError("JSONL record is not an object")
            uid = str(rec.get("unit_id") or rec.get("event_id") or "").strip()
            status = str(rec.get("status") or "").strip()
            if not uid or status not in ("ok", "error"):
                raise ValueError("JSONL record missing unit_id or valid status")
        except (UnicodeDecodeError, ValueError):
            corrupted_fragments.append(raw_line)
            continue

        if pack is not None:
            expected = pack.row_identity(expected_keys.get(uid))
            mismatched = [field for field, value in expected.items() if value is None or rec.get(field) != value]
            if mismatched:
                raise CheckpointIdentityError(
                    f"Checkpoint identity mismatch for unit {uid!r} in '{out_jsonl}': "
                    f"{', '.join(mismatched)} must match the current input and manifest"
                )

        needs_newline = nl_pos == -1
        valid_lines_bytes.append(raw_line + b"\n" if needs_newline else raw_line)
        if status == "ok":
            ok_ids.add(uid)
            err_ids.discard(uid)
            pid = str(rec.get("parent_id") or rec.get("event_id") or uid)
            ok_by_parent.setdefault(pid, []).append(rec)
            if rec.get("input_mode") == "long_doc" and isinstance(rec.get("result"), dict):
                mem = memories.setdefault(pid, DocumentEntityMemory())
                mem.update(int(rec.get("chunk_idx") or 0), str(rec.get("section_path") or ""), rec["result"])
        elif status == "error" and uid not in ok_ids:
            err_ids.add(uid)

    bad_blob = b"".join(corrupted_fragments)
    corrupt_bytes = len(bad_blob)
    if corrupt_bytes and not read_only:
        bak_path = out_jsonl.with_suffix(out_jsonl.suffix + ".corrupt_tail.bak")
        with bak_path.open("ab") as bfh:
            bfh.write(f"--- STRIPPED AT {utc_now_iso()} ({corrupt_bytes} bytes) ---\n".encode("utf-8"))
            bfh.write(bad_blob + b"\n")
            bfh.flush()
            os.fsync(bfh.fileno())

    if (corrupt_bytes or needs_newline) and not read_only:
        clean_blob = b"".join(valid_lines_bytes)
        with out_jsonl.open("r+b") as fh:
            fh.seek(0)
            fh.write(clean_blob)
            fh.truncate(len(clean_blob))
            fh.flush()
            os.fsync(fh.fileno())
        if corrupt_bytes:
            log_warn(
                f"Stripped {corrupt_bytes} corrupted/partial bytes from '{out_jsonl.name}' "
                f"(archived to '{bak_path.name}'); {len(ok_ids)} valid ok records preserved."
            )

    skip_ids = ok_ids if retry_errors else (ok_ids | err_ids)
    return skip_ids, err_ids, memories, ok_by_parent, corrupt_bytes


# ------------------------------------------------------------------------------
# 6. Post-Parse Domain Hygiene & Document-Level Graph Reducer
# ------------------------------------------------------------------------------

class EvidenceValidationError(ValueError):
    pass


def validate_extraction_references(
    raw_obj: dict[str, Any],
    valid_post_ids: set[str],
    valid_memory_sub_ids: set[str] | None,
    *,
    active_schema: dict[str, Any] = DEFAULT_UNIFIED_JSON_SCHEMA,
) -> bool:
    """Check raw graph references before normalization. Return whether canonical fields are used."""
    subevent_ids: set[str] = set()
    canonical_fields = False
    singular_evidence_keys = ("evidence_post_id", "source_post_id")
    schema_properties = active_schema.get("properties") or {}
    for field_name, canonical_keys in (
        ("subevents", {"subevent_id", "evidence_post_ids"}),
        ("kg_triples", {"evidence_post_ids"}),
        ("event_logic_edges", {"src_id", "dst_id", "evidence_post_ids"}),
    ):
        item_properties = {}
        match schema_properties.get(field_name):
            case {"items": {"properties": dict() as properties}}:
                item_properties = properties
        canonical_fields |= not canonical_keys.isdisjoint(item_properties)
        items = raw_obj.get(field_name, [])
        if not isinstance(items, list):
            raise EvidenceValidationError(f"{field_name} must be an array")
        for idx, item in enumerate(items):
            path = f"{field_name}[{idx}]"
            if not isinstance(item, dict):
                raise EvidenceValidationError(f"{path} must be an object")

            canonical_item = not canonical_keys.isdisjoint(item)
            canonical_fields |= canonical_item
            if (
                "evidence_post_ids" in item_properties
                or "evidence_post_ids" in item
                or (canonical_item and not any(key in item for key in singular_evidence_keys))
            ):
                evidence_ids = item.get("evidence_post_ids")
                if not isinstance(evidence_ids, list) or not evidence_ids:
                    raise EvidenceValidationError(f"{path}.evidence_post_ids must be a non-empty array")
                for post_id in evidence_ids:
                    if not isinstance(post_id, str) or post_id not in valid_post_ids:
                        raise EvidenceValidationError(f"{path}.evidence_post_ids includes invalid ID {post_id!r}")
            for key in singular_evidence_keys:
                if key in item:
                    post_id = item[key]
                    if not isinstance(post_id, str) or post_id not in valid_post_ids:
                        raise EvidenceValidationError(f"{path}.{key} has invalid ID {post_id!r}")

            if field_name == "subevents":
                sid = item.get("subevent_id", item.get("sub_id"))
                if not isinstance(sid, str) or not sid.strip() or item.get("sub_id", sid) != sid:
                    raise EvidenceValidationError(f"{path} has invalid subevent ID {sid!r}")
                if sid in subevent_ids:
                    raise EvidenceValidationError(f"{path} has duplicate subevent ID {sid!r}")
                subevent_ids.add(sid)
            elif field_name == "event_logic_edges":
                canonical_endpoints = "src_id" in item or "dst_id" in item
                pairs = [("src_id", "dst_id")] if canonical_endpoints else []
                if not canonical_endpoints or "src" in item or "dst" in item:
                    pairs.append(("src", "dst"))
                allowed_ids = subevent_ids | (valid_memory_sub_ids or set())
                for src_key, dst_key in pairs:
                    src, dst = item.get(src_key), item.get(dst_key)
                    if (
                        not isinstance(src, str) or not isinstance(dst, str) or src == dst
                        or src not in allowed_ids or dst not in allowed_ids
                    ):
                        raise EvidenceValidationError(f"{path} has invalid endpoints {src!r} -> {dst!r}")
    return canonical_fields


def post_validate_unified(
    raw_obj: dict[str, Any],
    unit: ExtractionUnit,
    active_schema: dict[str, Any],
    *,
    valid_memory_sub_ids: set[str] | None = None,
) -> dict[str, Any]:
    """Validate against GBNF JSON Schema + apply zero-token PLA/CCG vs Foreign hull & edge hygiene."""
    canonical_fields = validate_extraction_references(
        raw_obj,
        unit.valid_evidence_refs,
        valid_memory_sub_ids if unit.mode == "long_doc" else None,
        active_schema=active_schema,
    )
    validate_json_against_schema(raw_obj, active_schema)

    validate_x_extraction_strict = getattr(_x_contract, "validate_x_extraction_strict", None)
    if unit.mode == "x_cluster" and canonical_fields and validate_x_extraction_strict is not None:
        try:
            valid, errors = validate_x_extraction_strict(
                copy.deepcopy(raw_obj), valid_post_ids=set(unit.valid_evidence_refs)
            )
        except ValueError as exc:
            raise EvidenceValidationError(str(exc)) from exc
        if not valid:
            raise EvidenceValidationError(f"Strict extraction validation failed: {errors}")

    if canonical_fields or (
        active_schema is not DEFAULT_UNIFIED_JSON_SCHEMA
        and "pla_ccg_hulls" not in (active_schema.get("properties") or {})
    ):
        return raw_obj

    raw_hulls = [str(x).strip() for x in (raw_obj.get("pla_ccg_hulls") or []) if str(x).strip()]
    foreign_vessels = list(dict.fromkeys(str(x).strip() for x in (raw_obj.get("foreign_vessels") or []) if str(x).strip()))

    verified_hulls: list[str] = []
    rejected_hulls: list[str] = []
    for h in raw_hulls:
        if _FOREIGN_PREFIX_RE.search(h):
            if h not in foreign_vessels:
                foreign_vessels.append(h)
            rejected_hulls.append(h)
        elif _SHIP_CLASS_ONLY_RE.match(h) or _YEAR_ONLY_RE.match(h):
            rejected_hulls.append(h)
        elif h not in verified_hulls:
            verified_hulls.append(h)

    clean_entities: list[dict[str, Any]] = []
    seen_ent: set[tuple[str, str]] = set()
    for ent in raw_obj.get("entities") or []:
        if not isinstance(ent, dict):
            continue
        name = str(ent.get("name") or "").strip()
        if not name:
            continue
        etype = str(ent.get("entity_type") or "other").strip()
        side = str(ent.get("side") or "FOREIGN").strip().upper()
        if side not in ALLOWED_SIDES:
            side = "FOREIGN" if _FOREIGN_PREFIX_RE.search(name) else "PLA"
        if _FOREIGN_PREFIX_RE.search(name):
            side = "FOREIGN"
            etype = "foreign_vessel"
            if name not in foreign_vessels:
                foreign_vessels.append(name)
        ekey = (name.lower(), etype)
        if ekey not in seen_ent:
            seen_ent.add(ekey)
            clean_entities.append({"name": name, "entity_type": etype, "side": side})

    def _safe_conf_val(val: Any, default: float) -> float:
        if val is None or isinstance(val, bool):
            return default
        try:
            fv = float(val)
        except (TypeError, ValueError):
            return default
        if not math.isfinite(fv):
            return default
        return round(max(0.0, min(1.0, fv)), 3)

    clean_triples: list[dict[str, Any]] = []
    for tr in raw_obj.get("kg_triples") or []:
        if not isinstance(tr, dict):
            continue
        h = str(tr.get("head") or "").strip()
        rel = re.sub(r"\s+", "_", str(tr.get("relation") or "").strip())[:64]
        t = str(tr.get("tail") or "").strip()
        if not (h and rel and t):
            continue
        clean_triples.append(
            {
                "head": h,
                "relation": rel,
                "tail": t,
                "confidence": _safe_conf_val(tr.get("confidence"), 0.75),
                "evidence_post_id": tr["evidence_post_id"],
            }
        )

    clean_subevents: list[dict[str, Any]] = []
    for se in raw_obj.get("subevents") or []:
        if not isinstance(se, dict):
            continue
        trig = str(se.get("trigger") or "").strip()
        clean_subevents.append(
            {
                "sub_id": se["sub_id"],
                "time_norm": str(se.get("time_norm") or unit.occurred_date or "").strip(),
                "trigger": trig,
                "actor": str(se.get("actor") or "").strip(),
                "target": str(se.get("target") or "").strip(),
                "location": str(se.get("location") or "").strip(),
                "event_type": str(se.get("event_type") or unit.default_event_type or "other").strip(),
                "source_post_id": se["source_post_id"],
                "quote_anchor": str(se.get("quote_anchor") or "").strip()[:60],
            }
        )

    clean_edges: list[dict[str, Any]] = []
    seen_edges: set[tuple[str, str, str]] = set()
    for ed in raw_obj.get("event_logic_edges") or []:
        if not isinstance(ed, dict):
            continue
        src = ed["src"]
        dst = ed["dst"]
        rel = str(ed.get("rel") or "").strip().upper()
        if rel not in ALLOWED_LOGIC_RELS:
            continue
        if (src, rel, dst) in seen_edges:
            continue
        seen_edges.add((src, rel, dst))
        clean_edges.append(
            {
                "src": src,
                "rel": rel,
                "dst": dst,
                "confidence": _safe_conf_val(ed.get("confidence"), 0.78),
                "evidence_post_id": ed["evidence_post_id"],
            }
        )

    modality = str(raw_obj.get("epistemic_modality") or "").strip().upper()
    if modality not in ALLOWED_MODALITIES:
        modality = "DOCTRINAL_CAPABILITY" if unit.mode == "long_doc" else "OBSERVED_EVENT"

    return {
        "canonical_event_title_zh": str(raw_obj.get("canonical_event_title_zh") or "").strip(),
        "event_summary_zh": str(raw_obj.get("event_summary_zh") or "").strip(),
        "epistemic_modality": modality,
        "pla_ccg_hulls": verified_hulls,
        "rejected_hulls": rejected_hulls,
        "foreign_vessels": foreign_vessels,
        "entities": clean_entities,
        "kg_triples": clean_triples,
        "subevents": clean_subevents,
        "event_logic_edges": clean_edges,
    }


_GLOBAL_SUB_RE = re.compile(r"^c\d{4}_")


def _to_global_sub_id(raw_id: str, chunk_idx: int) -> str:
    return raw_id if _GLOBAL_SUB_RE.match(raw_id) else f"c{chunk_idx:04d}_{raw_id}"


def reduce_long_document_chunks(doc_id: str, ok_chunk_records: list[dict[str, Any]]) -> dict[str, Any]:
    """Merge chunk-level long_doc extractions into one report-level graph with overlap subevent deduplication."""
    ordered = sorted(ok_chunk_records, key=lambda r: int(r.get("chunk_idx") or 0))
    sub_remap: dict[str, str] = {}
    prev_chunk_sigs: list[tuple[str, str, str, str]] = []
    merged_subs: list[dict[str, Any]] = []
    merged_edges: list[dict[str, Any]] = []
    seen_edge_keys: set[tuple[str, str, str]] = set()
    merged_entities: dict[tuple[str, str], dict[str, Any]] = {}
    merged_triples: list[dict[str, Any]] = []
    hulls: list[str] = []
    foreign: list[str] = []
    summaries: list[str] = []

    for rec in ordered:
        cidx = int(rec.get("chunk_idx") or 0)
        res = rec.get("result") or {}
        if not isinstance(res, dict):
            continue
        if res.get("event_summary_zh"):
            summaries.append(str(res["event_summary_zh"]))
        hulls.extend(res.get("pla_ccg_hulls") or [])
        foreign.extend(res.get("foreign_vessels") or [])
        for ent in res.get("entities") or []:
            if isinstance(ent, dict):
                k = (normalize_key(str(ent.get("name") or "")), str(ent.get("entity_type") or ""))
                merged_entities.setdefault(k, ent)
        merged_triples.extend(res.get("kg_triples") or [])

        cur_sigs: list[tuple[str, str, str, str]] = []
        for se in res.get("subevents") or []:
            if not isinstance(se, dict) or not se.get("sub_id"):
                continue
            gsid = _to_global_sub_id(str(se["sub_id"]), cidx)
            act = normalize_key(str(se.get("actor") or ""))
            trg = normalize_key(str(se.get("trigger") or ""))
            tn = str(se.get("time_norm") or "")

            dup_target = None
            for p_act, p_trg, p_tn, p_gsid in prev_chunk_sigs:
                if p_act == act and p_tn == tn and trg and p_trg and (
                    p_trg[:10] == trg[:10] or p_trg in trg or trg in p_trg
                ):
                    dup_target = p_gsid
                    break
            if dup_target:
                sub_remap[gsid] = dup_target
                continue
            sub_remap[gsid] = gsid
            merged_subs.append({**se, "sub_id": gsid})
            cur_sigs.append((act, trg, tn, gsid))
        prev_chunk_sigs = cur_sigs

        for ed in res.get("event_logic_edges") or []:
            if not isinstance(ed, dict):
                continue
            g_src = sub_remap.get(_to_global_sub_id(str(ed.get("src") or ""), cidx), _to_global_sub_id(str(ed.get("src") or ""), cidx))
            g_dst = sub_remap.get(_to_global_sub_id(str(ed.get("dst") or ""), cidx), _to_global_sub_id(str(ed.get("dst") or ""), cidx))
            if not g_src or not g_dst or g_src == g_dst:
                continue
            ek = (g_src, str(ed.get("rel") or ""), g_dst)
            if ek not in seen_edge_keys:
                seen_edge_keys.add(ek)
                merged_edges.append({**ed, "src": g_src, "dst": g_dst})

    return {
        "schema": SCHEMA_RECORD_TAG,
        "status": "ok",
        "input_mode": "long_doc_reduced",
        "corpus_type": "RAND_ANALYTICAL",
        "event_id": f"doc:rand:{doc_id}",
        "parent_id": doc_id,
        "runner_version": RUNNER_VERSION,
        "chunk_count": len(ordered),
        "extracted_at_utc": utc_now_iso(),
        "result": {
            "canonical_event_title_zh": doc_id,
            "event_summary_zh": "；".join(summaries[:4])[:320],
            "pla_ccg_hulls": list(dict.fromkeys(hulls)),
            "foreign_vessels": list(dict.fromkeys(foreign)),
            "entities": list(merged_entities.values()),
            "kg_triples": merged_triples,
            "subevents": merged_subs,
            "event_logic_edges": merged_edges,
        },
    }


# ------------------------------------------------------------------------------
# 7. llama-server Watchdog, 1-Token Canary & Auto-Restart Manager
# ------------------------------------------------------------------------------

class ServerUnavailableError(RuntimeError):
    """Raised when llama-server cannot be reached or fails health/canary checks after max restarts."""


class RuntimeMetadataError(ValueError):
    pass


class LlamaServerWatchdog:
    """Monitors llama-server health + 1-token GBNF canary and auto-restarts on failure."""

    def __init__(
        self,
        *,
        base_url: str,
        runtime_dir: pathlib.Path,
        restart_cmd: str | None,
        pid_file: pathlib.Path | None,
        log_file: pathlib.Path | None,
        startup_timeout_s: int = 180,
        max_restarts: int = 3,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.backend = "llama.cpp"
        self.runtime_dir = runtime_dir
        self.env_json_path = runtime_dir / "server_env.json"
        try:
            self.server_env = json.loads(self.env_json_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            self.server_env = {}
        except (OSError, ValueError) as exc:
            raise RuntimeMetadataError(f"Cannot read runtime metadata '{self.env_json_path}': {exc}") from exc
        if not isinstance(self.server_env, dict):
            raise RuntimeMetadataError(f"Runtime metadata '{self.env_json_path}' must be a JSON object")

        default_launcher = runtime_dir / "launch_llama_server.sh"
        self.restart_cmd = restart_cmd or (
            str(default_launcher)
            if default_launcher.is_file()
            else str(self.server_env.get("launcher_script") or "")
        ) or None
        self.pid_file = pid_file or pathlib.Path(
            str(self.server_env.get("pid_file") or (runtime_dir / "llama_server.pid"))
        )
        self.log_file = log_file or pathlib.Path(
            str(self.server_env.get("log_file") or (runtime_dir / "llama_server.log"))
        )
        self.startup_timeout_s = max(5, int(startup_timeout_s))
        self.max_restarts = max(0, int(max_restarts))
        self.restart_count = 0
        self.total_restarts_lifetime = 0
        self.active_model_name = str(self.server_env.get("quant_id") or "qwen4-35b-a3b-gsq-rco")
        self.quant_id = str(self.server_env.get("quant_id") or "UNKNOWN_EXTERNAL_SERVER")
        self.shard1_sha256 = str(self.server_env.get("shard1_sha256") or "")
        self._managed_proc: subprocess.Popen[bytes] | None = None

    def probe_http_health(self, timeout_s: float = 2.0) -> bool:
        paths = [("/v1/models", "data")]
        if self.backend == "llama.cpp":
            paths.insert(0, ("/health", "status"))
        for path, key in paths:
            req = urllib.request.Request(f"{self.base_url}{path}", method="GET")
            try:
                with _DIRECT_OPENER.open(req, timeout=timeout_s) as resp:
                    if not (200 <= resp.status < 300):
                        return False
                    payload = json.loads(resp.read(65536).decode("utf-8", errors="replace"))
                    if path == "/health" and isinstance(payload, dict) and payload.get("status") not in ("ok", None):
                        return False
                    if path == "/v1/models" and isinstance(payload, dict):
                        data = payload.get("data") or payload.get("models")
                        if isinstance(data, list) and data and isinstance(data[0], dict):
                            mid = data[0].get("id") or data[0].get("name")
                            if not mid:
                                return False
                            self.active_model_name = str(mid)
                        else:
                            return False
            except Exception:
                return False
        return True

    def probe_inference_canary(self, timeout_s: float = 25.0) -> bool:
        """1-token GBNF inference canary (detects wedged CUDA slots where /health still returns 200)."""
        canary_schema = {
            "type": "object",
            "properties": {"ok": {"type": "boolean"}},
            "required": ["ok"],
            "additionalProperties": False,
        }
        body = {
            "model": self.active_model_name,
            "messages": [{"role": "user", "content": "Return {\"ok\": true}."}],
            "temperature": 0.0,
            "max_tokens": 16,
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "watchdog_canary", "strict": True, "schema": canary_schema},
            },
            "chat_template_kwargs": {"enable_thinking": False},
        }
        if self.backend != "llama.cpp":
            body.pop("chat_template_kwargs")
        req = urllib.request.Request(
            f"{self.base_url}/v1/chat/completions",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with _DIRECT_OPENER.open(req, timeout=timeout_s) as resp:
                if resp.status != 200:
                    return False
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
                content = (((payload.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
                parsed = json.loads(content)
                return isinstance(parsed, dict) and isinstance(parsed.get("ok"), bool)
        except Exception:
            return False

    def stop_server(self) -> None:
        """Cleanly reap managed or PID-tracked llama-server process group to release GPU VRAM."""
        pids_to_stop: set[int] = set()
        if self._managed_proc is not None and self._managed_proc.poll() is None:
            pids_to_stop.add(self._managed_proc.pid)
        if self.pid_file and self.pid_file.is_file():
            try:
                raw_pid = int(self.pid_file.read_text(encoding="utf-8").strip())
                if raw_pid > 1:
                    pids_to_stop.add(raw_pid)
            except Exception:
                pass

        for pid in list(pids_to_stop):
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    capture_output=True,
                    check=False,
                )
                pids_to_stop.discard(pid)
                continue
            try:
                if hasattr(os, "killpg"):
                    try:
                        pgid = os.getpgid(pid)
                        if pgid > 1:
                            os.killpg(pgid, signal.SIGTERM)
                    except Exception:
                        os.kill(pid, signal.SIGTERM)
                else:
                    os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pids_to_stop.discard(pid)
            except Exception as exc:
                log_warn(f"SIGTERM on llama-server PID {pid} raised: {exc}")

        deadline = time.monotonic() + 6.0
        while time.monotonic() < deadline:
            alive = False
            for pid in list(pids_to_stop):
                try:
                    os.kill(pid, 0)
                    alive = True
                except OSError:
                    pids_to_stop.discard(pid)
            if not alive:
                break
            time.sleep(0.25)

        for pid in pids_to_stop:
            try:
                sig_kill = getattr(signal, "SIGKILL", signal.SIGTERM)
                if os.name != "nt" and hasattr(os, "killpg"):
                    try:
                        pgid = os.getpgid(pid)
                        if pgid > 1:
                            os.killpg(pgid, sig_kill)
                    except Exception:
                        os.kill(pid, sig_kill)
                else:
                    os.kill(pid, sig_kill)
            except OSError:
                pass

        if self._managed_proc is not None:
            try:
                self._managed_proc.wait(timeout=2.0)
            except Exception:
                pass
            self._managed_proc = None

    def ensure_healthy(self, *, run_canary: bool = False, force_restart: bool = False) -> None:
        if not force_restart and self.probe_http_health():
            if not run_canary or self.probe_inference_canary():
                return
            log_warn("llama-server HTTP /health responded 200, but 1-token GBNF inference canary FAILED! Restarting...")

        if self.restart_count >= self.max_restarts:
            raise ServerUnavailableError(
                f"llama-server at {self.base_url} is unhealthy and max_restarts ({self.max_restarts}) exhausted."
            )
        if not self.restart_cmd:
            raise ServerUnavailableError(
                f"llama-server at {self.base_url} is down and no restart command / launch_llama_server.sh was configured."
            )

        self.restart_count += 1
        self.total_restarts_lifetime += 1
        log_warn(
            f"Watchdog restarting llama-server (attempt {self.restart_count}/{self.max_restarts}) via: {self.restart_cmd}"
        )
        self.stop_server()

        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        log_fh = self.log_file.open("ab")
        popen_kwargs: dict[str, Any] = {
            "shell": True,
            "stdout": log_fh,
            "stderr": subprocess.STDOUT,
            "stdin": subprocess.DEVNULL,
        }
        if os.name != "nt":
            popen_kwargs["start_new_session"] = True
        else:
            popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)

        proc = subprocess.Popen(self.restart_cmd, **popen_kwargs)
        log_fh.close()
        self._managed_proc = proc
        if self.pid_file:
            self.pid_file.parent.mkdir(parents=True, exist_ok=True)
            self.pid_file.write_text(f"{proc.pid}\n", encoding="utf-8")

        deadline = time.monotonic() + self.startup_timeout_s
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise ServerUnavailableError(
                    f"Respawned llama-server (PID={proc.pid}) exited early with code {proc.returncode}"
                )
            if self.probe_http_health(timeout_s=1.5) and self.probe_inference_canary(timeout_s=25.0):
                log_info(f"llama-server respawned & passed GBNF canary (PID={proc.pid}).")
                return
            time.sleep(0.5)

        self.stop_server()
        raise ServerUnavailableError(
            f"Respawned llama-server did not pass /health + GBNF canary within {self.startup_timeout_s}s"
        )

    def note_unit_success(self, consecutive_ok: int) -> None:
        # Reset consecutive restart breaker after 20 straight healthy extractions
        if consecutive_ok > 0 and consecutive_ok % 20 == 0 and self.restart_count > 0:
            self.restart_count = 0


# ------------------------------------------------------------------------------
# 8. GBNF HTTP Caller + 3-Tier Recovery (Normal -> Concise Retry -> Half-Split)
# ------------------------------------------------------------------------------

def _extract_json_object(raw_text: str) -> dict[str, Any]:
    s = (raw_text or "").strip()
    if not s:
        raise ValueError("EMPTY_COMPLETION_CONTENT")
    s_no_think = re.sub(r"<think>[\s\S]*?</think>", "", s, flags=re.IGNORECASE).strip()
    for cand in (s_no_think, s):
        if not cand:
            continue
        if cand.startswith("```"):
            cand = re.sub(r"^```(?:json)?\s*", "", cand)
            cand = re.sub(r"\s*```$", "", cand).strip()
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
        m = re.search(r"\{[\s\S]*\}", cand)
        if m:
            try:
                obj = json.loads(m.group(0))
                if isinstance(obj, dict):
                    return obj
            except json.JSONDecodeError:
                continue
    raise ValueError(f"NON_JSON_COMPLETION:{s[:160]}")


@dataclass(frozen=True, slots=True)
class ModelCompletion:
    raw_text: str
    model: str
    finish_reason: str
    prompt_tokens: int | None
    completion_tokens: int | None
    tokens_total: int | None
    decode_seconds: float | None


@dataclass(slots=True)
class UnitMeasurements:
    attempts: int = 0
    responses: list[ModelCompletion] = field(default_factory=list)
    raw_model_output: Any = None

    def metrics(self) -> dict[str, Any]:
        stats: dict[str, Any] = {}
        for name in ("prompt_tokens", "completion_tokens", "tokens_total", "decode_seconds"):
            values = [getattr(response, name) for response in self.responses]
            stats[name] = sum(values) if values and all(value is not None for value in values) else None
        tokens = stats["completion_tokens"]
        seconds = stats["decode_seconds"]
        stats["decode_tokens_per_second"] = (
            tokens / seconds if tokens is not None and tokens > 0 and seconds is not None and seconds > 0 else None
        )
        return stats


def call_llama_gbnf_once(
    *,
    base_url: str,
    model_name: str,
    messages: list[dict[str, Any]],
    json_schema: dict[str, Any],
    timeout_s: int,
    max_output_tokens: int,
    repeat_penalty: float = 1.1,
    backend: str = "llama.cpp",
) -> ModelCompletion:
    body = {
        "model": model_name,
        "messages": messages,
        "temperature": 0.1,
        "repeat_penalty": repeat_penalty,
        "max_tokens": int(max_output_tokens),
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "gpu_kit_structured_output",
                "strict": True,
                "schema": json_schema,
            },
        },
        "chat_template_kwargs": {"enable_thinking": False},
    }
    if backend != "llama.cpp":
        body.pop("repeat_penalty")
        body.pop("chat_template_kwargs")
    encoded = sanitize_utf8(json.dumps(body, ensure_ascii=False)).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}/v1/chat/completions",
        data=encoded,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with _DIRECT_OPENER.open(req, timeout=timeout_s) as resp:
        if not (200 <= resp.status < 300):
            raise urllib.error.HTTPError(req.full_url, resp.status, "Non-2xx from llama-server", resp.headers, None)
        payload = json.loads(resp.read().decode("utf-8", errors="replace"))

    choice = (payload.get("choices") or [{}])[0]
    finish_reason = str(choice.get("finish_reason") or "unknown")
    msg = choice.get("message") or {}
    usage = payload.get("usage") or {}
    predicted_ms = (payload.get("timings") or {}).get("predicted_ms")
    return ModelCompletion(
        raw_text=str(msg.get("content") or msg.get("reasoning_content") or ""),
        model=str(payload.get("model") or model_name),
        finish_reason=finish_reason,
        prompt_tokens=usage.get("prompt_tokens"),
        completion_tokens=usage.get("completion_tokens"),
        tokens_total=usage.get("total_tokens"),
        decode_seconds=predicted_ms / 1000 if predicted_ms is not None else None,
    )


def _build_messages_for_unit(
    unit: ExtractionUnit,
    *,
    system_prompt: str,
    memory_header: str,
) -> list[dict[str, Any]]:
    if unit.custom_messages is not None:
        msgs = copy.deepcopy(unit.custom_messages)
        if memory_header and msgs and msgs[-1].get("role") == "user" and isinstance(msgs[-1].get("content"), str):
            msgs[-1]["content"] = memory_header + msgs[-1]["content"]
        return msgs

    full_user_text = f"{memory_header}{unit.prompt_body}"
    if unit.image_data_urls:
        user_content: Any = [{"type": "text", "text": full_user_text}]
        for data_url in unit.image_data_urls:
            user_content.append({"type": "image_url", "image_url": {"url": data_url}})
    else:
        user_content = full_user_text

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_content},
    ]


def _is_transport_or_server_error(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, ConnectionError, OSError)):
        if isinstance(exc, urllib.error.HTTPError):
            return exc.code >= 500
        return True
    if isinstance(exc, urllib.error.URLError):
        return True
    return False


def extract_unit_with_recovery(
    unit: ExtractionUnit,
    *,
    watchdog: LlamaServerWatchdog,
    default_schema: dict[str, Any],
    memory: DocumentEntityMemory | None,
    max_output_tokens: int,
    timeout_s: int,
    measurements: UnitMeasurements,
    split_depth: int = 0,
) -> dict[str, Any]:
    """
    Execute 1 extraction unit with:
      - Automatic server health recovery & retry if llama-server crashes mid-request
      - Concise GBNF anti-truncation retry on JSON truncation / schema validation error
      - Midpoint paragraph/sentence half-split fallback for overflowing long_doc chunks
    """
    active_schema = unit.custom_schema or default_schema
    base_sys = unit.custom_system_prompt or SYSTEM_PROMPT_UNIFIED
    mem_header = memory.render_header(unit.chunk_idx) if memory else ""
    valid_mem_sids = memory.seen_sub_ids if memory else set()

    def _invoke(sys_prompt: str, max_toks: int, rep_pen: float) -> dict[str, Any]:
        msgs = _build_messages_for_unit(unit, system_prompt=sys_prompt, memory_header=mem_header)
        for srv_try in range(2):
            measurements.attempts += 1
            try:
                response = call_llama_gbnf_once(
                    backend=watchdog.backend,
                    base_url=watchdog.base_url,
                    model_name=watchdog.active_model_name,
                    messages=msgs,
                    json_schema=active_schema,
                    timeout_s=timeout_s,
                    max_output_tokens=max_toks,
                    repeat_penalty=rep_pen,
                )
                measurements.responses.append(response)
                measurements.raw_model_output = response.raw_text
                parsed = _extract_json_object(response.raw_text)
                measurements.raw_model_output = parsed
                validated = post_validate_unified(
                    parsed, unit, active_schema, valid_memory_sub_ids=valid_mem_sids
                )
                if response.finish_reason == "length":
                    raise ValueError(f"TRUNCATED_LENGTH:max_tokens={max_toks}")
                return validated
            except OSError as exc:
                if srv_try == 0 and _is_transport_or_server_error(exc):
                    log_warn(f"Transport/server error on unit '{unit.unit_id}' ({exc}); triggering watchdog check...")
                    watchdog.ensure_healthy(run_canary=True)
                    continue
                raise
        raise RuntimeError("Unreachable")

    try:
        return _invoke(base_sys, max_output_tokens, 1.1)
    except EvidenceValidationError:
        raise
    except ValueError as first_val_err:
        retry_hint = _RETRY_HINT_BY_MODE.get(unit.mode, _RETRY_HINT_BY_MODE["x_cluster"])
        retry_max_toks = min(3200, max(max_output_tokens, 2400))
        try:
            return _invoke(base_sys + retry_hint, retry_max_toks, 1.15)
        except EvidenceValidationError:
            raise
        except ValueError as second_err:
            if (
                unit.mode == "long_doc"
                and split_depth == 0
                and len(unit.chunk_text_for_split) >= 600
                and active_schema is DEFAULT_UNIFIED_JSON_SCHEMA
            ):
                log_warn(
                    f"Chunk '{unit.unit_id}' failed concise retry ({second_err}); splitting into 2 half-windows..."
                )
                return _adaptive_half_split_long_doc(
                    unit,
                    watchdog=watchdog,
                    default_schema=default_schema,
                    memory=memory,
                    max_output_tokens=max_output_tokens,
                    timeout_s=timeout_s,
                    measurements=measurements,
                )
            raise second_err from first_val_err


def _adaptive_half_split_long_doc(
    unit: ExtractionUnit,
    *,
    watchdog: LlamaServerWatchdog,
    default_schema: dict[str, Any],
    memory: DocumentEntityMemory | None,
    max_output_tokens: int,
    timeout_s: int,
    measurements: UnitMeasurements,
) -> dict[str, Any]:
    txt = unit.chunk_text_for_split
    mid = len(txt) // 2
    split_pos = txt.find("\n\n", mid)
    if split_pos < 0 or split_pos > int(len(txt) * 0.85):
        m = re.search(r"[。！？.!?]\s+", txt[mid:])
        split_pos = (mid + m.end()) if m else mid
    halves = [txt[:split_pos].strip(), txt[split_pos:].strip()]

    merged: dict[str, Any] = {
        "canonical_event_title_zh": "",
        "event_summary_zh": "",
        "epistemic_modality": "DOCTRINAL_CAPABILITY",
        "pla_ccg_hulls": [],
        "rejected_hulls": [],
        "foreign_vessels": [],
        "entities": [],
        "kg_triples": [],
        "subevents": [],
        "event_logic_edges": [],
    }
    raw_halves: list[Any] = []

    for part_idx, part_txt in enumerate(halves):
        if not part_txt:
            continue
        sub_unit = ExtractionUnit(
            mode="long_doc",
            corpus_type=unit.corpus_type,
            unit_id=f"{unit.unit_id}_p{part_idx}",
            parent_id=unit.parent_id,
            chunk_idx=unit.chunk_idx,
            section_path=unit.section_path,
            page_range=unit.page_range,
            occurred_date=unit.occurred_date,
            default_event_type=unit.default_event_type,
            valid_evidence_refs=unit.valid_evidence_refs | {f"{unit.unit_id}_p{part_idx}"},
            prompt_body=build_long_doc_prompt_body(
                doc_id=unit.parent_id,
                chunk_id=unit.unit_id,
                section_path=unit.section_path,
                page_range=unit.page_range,
                text=part_txt,
            ),
            raw_context_text=part_txt,
            chunk_text_for_split=part_txt,
        )
        res = extract_unit_with_recovery(
            sub_unit,
            watchdog=watchdog,
            default_schema=default_schema,
            memory=memory,
            max_output_tokens=max_output_tokens,
            timeout_s=timeout_s,
            measurements=measurements,
            split_depth=1,
        )
        raw_halves.append(measurements.raw_model_output)
        if not merged["canonical_event_title_zh"]:
            merged["canonical_event_title_zh"] = res.get("canonical_event_title_zh") or ""
        if res.get("epistemic_modality") == "OBSERVED_EVENT":
            merged["epistemic_modality"] = "OBSERVED_EVENT"
        merged["event_summary_zh"] = "；".join(
            x for x in (merged["event_summary_zh"], res.get("event_summary_zh") or "") if x
        )[:220]

        remap: dict[str, str] = {}
        for se in res.get("subevents") or []:
            new_sid = f"H{part_idx}_{se['sub_id']}"
            remap[se["sub_id"]] = new_sid
            merged["subevents"].append({**se, "sub_id": new_sid})
        for ed in res.get("event_logic_edges") or []:
            merged["event_logic_edges"].append(
                {
                    **ed,
                    "src": remap.get(ed["src"], ed["src"]),
                    "dst": remap.get(ed["dst"], ed["dst"]),
                }
            )
        for k in ("pla_ccg_hulls", "rejected_hulls", "foreign_vessels"):
            merged[k] = list(dict.fromkeys(merged[k] + (res.get(k) or [])))
        merged["entities"].extend(res.get("entities") or [])
        merged["kg_triples"].extend(res.get("kg_triples") or [])

    measurements.raw_model_output = raw_halves
    return merged


# ------------------------------------------------------------------------------
# 9. AutoDL Auto-Shutdown Helper & Deadman Stall Timer
# ------------------------------------------------------------------------------

def trigger_autodl_shutdown(
    *,
    reason: str,
    summary_path: pathlib.Path,
    grace_seconds: int = 15,
    simulate: bool = False,
) -> dict[str, Any]:
    """Safely flush all filesystems and power off Linux/AutoDL instance to halt GPU billing."""
    receipt_path = summary_path.with_name(summary_path.stem + ".shutdown_receipt.json")
    receipt: dict[str, Any] = {
        "triggered_at_utc": utc_now_iso(),
        "reason": reason,
        "platform": sys.platform,
        "os_name": os.name,
        "grace_seconds": grace_seconds,
        "simulated": bool(simulate or os.name == "nt"),
        "executed_command": None,
    }

    if grace_seconds > 0 and not simulate:
        log_warn(
            f"[AUTO-SHUTDOWN] Batch complete ({reason}). Shutting down instance in {grace_seconds}s "
            "to stop AutoDL GPU billing! Press Ctrl+C now to cancel shutdown."
        )
        time.sleep(grace_seconds)

    if hasattr(os, "sync"):
        try:
            os.sync()
        except Exception:
            pass

    if simulate or os.name == "nt":
        note = "SIMULATED_SHUTDOWN" if simulate else "SKIPPED_ON_WINDOWS_HOST"
        receipt["note"] = note
        atomic_write_json(receipt_path, receipt)
        log_info(f"[AUTO-SHUTDOWN] {note} receipt written to {receipt_path}")
        return receipt

    candidates = [
        ["/sbin/shutdown", "-h", "now"],
        ["/usr/sbin/shutdown", "-h", "now"],
        ["shutdown", "-h", "now"],
        ["/sbin/poweroff"],
    ]
    chosen_cmd: list[str] | None = None
    for cmd in candidates:
        exe = cmd[0]
        if os.path.isabs(exe) and os.access(exe, os.X_OK):
            chosen_cmd = cmd
            break
        if not os.path.isabs(exe) and shutil.which(exe):
            chosen_cmd = cmd
            break

    receipt["executed_command"] = chosen_cmd
    atomic_write_json(receipt_path, receipt)
    if hasattr(os, "sync"):
        try:
            os.sync()
        except Exception:
            pass

    if not chosen_cmd:
        log_err("[AUTO-SHUTDOWN] Could not find /sbin/shutdown or poweroff binary in container!")
        return receipt

    log_warn(f"[AUTO-SHUTDOWN] Executing {' '.join(chosen_cmd)} ...")
    subprocess.run(chosen_cmd, check=False)
    return receipt


# ------------------------------------------------------------------------------
# 10. Main CLI & Orchestration Loop
# ------------------------------------------------------------------------------

def detect_input_mode(input_path: pathlib.Path, requested: str) -> str:
    if requested in ("x_cluster", "long_doc"):
        return requested
    if input_path.is_file():
        if input_path.suffix.lower() == ".jsonl":
            return "x_cluster"
        return "long_doc"
    if input_path.is_dir():
        has_jsonl = any(input_path.rglob("*.jsonl"))
        has_docs = any(
            p.suffix.lower() in {".txt", ".md", ".markdown", ".pdf"}
            for p in input_path.rglob("*")
            if p.is_file()
        )
        if has_jsonl and not has_docs:
            return "x_cluster"
        if has_docs and not has_jsonl:
            return "long_doc"
        if has_jsonl and has_docs:
            raise ValueError(
                f"Directory '{input_path}' contains BOTH .jsonl and .txt/.md/.pdf files; "
                "specify --input-mode x_cluster or --input-mode long_doc explicitly."
            )
    raise FileNotFoundError(f"Input path '{input_path}' does not exist or has no supported files")


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Zero-dependency universal GBNF batch extractor & watchdog for AutoDL (X JSONL packs + long TXT/MD reports)."
    )
    p.add_argument("--input", "-i", type=pathlib.Path, required=True, help="Input .jsonl task-pack OR folder/file of .txt/.md reports")
    p.add_argument("--output", "-o", type=pathlib.Path, required=True, help="Output checkpoint .jsonl path (resumable, fsync per unit)")
    p.add_argument("--pack-manifest", type=pathlib.Path, help="Bind checkpoint rows to pack ID, model hash, and contract hash")
    p.add_argument("--input-mode", choices=("auto", "x_cluster", "long_doc"), default="auto", help="Input adapter mode (default: auto)")
    p.add_argument("--reduced-output", type=pathlib.Path, default=None, help="Output .jsonl for report-level reduced graphs in long_doc mode")
    p.add_argument("--schema-file", type=pathlib.Path, default=None, help="Optional custom GBNF JSON Schema .json file")

    # Server & Watchdog options
    p.add_argument("--backend", choices=("llama.cpp", "vllm", "ollama"), default="llama.cpp")
    p.add_argument("--server-url", default=os.environ.get("LLAMA_SERVER_URL", "http://127.0.0.1:18080"), help="llama-server base URL")
    p.add_argument(
        "--runtime-dir",
        type=pathlib.Path,
        default=pathlib.Path(os.environ.get("AUTODL_TMP", "/root/autodl-tmp")) / "cloud_kit_runtime",
        help="Runtime directory created by autodl_oneclick_setup.sh",
    )
    p.add_argument("--server-restart-cmd", default=None, help="Command/script to respawn llama-server if health check fails")
    p.add_argument("--server-pid-file", type=pathlib.Path, default=None, help="Optional PID file for managed llama-server")
    p.add_argument("--server-startup-timeout", type=int, default=180, help="Seconds to wait for llama-server restart + canary")
    p.add_argument("--max-server-restarts", type=int, default=3, help="Max consecutive watchdog restarts before fail-closed stop")
    p.add_argument("--health-interval", type=int, default=15, help="Run proactive /health probe every N units")
    p.add_argument("--stop-server-on-exit", action="store_true", help="Terminate llama-server cleanly when batch exits")

    # Chunking & Generation parameters
    p.add_argument("--target-chunk-tokens", type=int, default=1600, help="Target tokens per sliding window in long_doc mode")
    p.add_argument("--max-chunk-tokens", type=int, default=1800, help="Max tokens per sliding window in long_doc mode")
    p.add_argument("--overlap-tokens", type=int, default=220, help="Overlap tokens between consecutive windows in long_doc mode")
    p.add_argument("--max-output-tokens", type=int, default=2600, help="Max completion tokens per GBNF call")
    p.add_argument("--timeout", type=int, default=180, help="HTTP timeout in seconds per GBNF call")
    p.add_argument("--limit", type=int, default=0, help="Optional cap on number of pending units to process (0 = all)")
    p.add_argument("--retry-errors", action="store_true", help="Re-run units previously recorded with status=='error'")
    p.add_argument("--dry-run", action="store_true", help="Scan inputs and checkpoint read-only and print JSON status")

    # Cost-protection & Auto-shutdown
    p.add_argument("--auto-shutdown", action="store_true", help="Run `shutdown -h now` on Linux/AutoDL when batch finishes to save GPU money")
    p.add_argument("--shutdown-on-fatal", action="store_true", help="Also shut down AutoDL if fatal server crash / stall breaker trips")
    p.add_argument("--shutdown-grace-seconds", type=int, default=15, help="Countdown seconds before `shutdown -h now` (default: 15)")
    p.add_argument("--simulate-shutdown", action="store_true", help="Write shutdown receipt JSON without invoking OS poweroff (for testing)")
    p.add_argument("--stall-timeout-minutes", type=float, default=20.0, help="Deadman watchdog timeout (minutes without unit progress; 0 disables)")
    p.add_argument("--max-wallclock-minutes", type=float, default=0.0, help="Optional hard wall-clock budget in minutes (0 = unlimited)")
    return p


def run_batch(args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    t_batch_start = time.monotonic()
    input_path = args.input.resolve()
    out_jsonl = args.output.resolve()
    summary_path = out_jsonl.with_suffix(out_jsonl.suffix + ".summary.json")

    mode = detect_input_mode(input_path, args.input_mode)
    pack = PackManifest.load(args.pack_manifest) if args.pack_manifest else None
    pack_id = pack.pack_id if pack else None
    active_schema = (
        json.loads(args.schema_file.read_text(encoding="utf-8"))
        if args.schema_file
        else DEFAULT_UNIFIED_JSON_SCHEMA
    )

    # 1. Build deterministic ordered ExtractionUnits and their checkpoint identities.
    cfg = ChunkerConfig(
        min_tokens=max(400, args.target_chunk_tokens - 200),
        target_tokens=args.target_chunk_tokens,
        max_tokens=max(args.target_chunk_tokens, args.max_chunk_tokens),
        overlap_tokens=max(0, args.overlap_tokens),
    )
    all_units = (
        load_x_cluster_task_packs(input_path, pack=pack)
        if mode == "x_cluster"
        else load_long_doc_units(input_path, cfg=cfg, pack=pack, quiet=args.dry_run)
    )
    # 2. Check checkpoint identities before repair or replaying completed work.
    task_keys = {unit.unit_id: unit.task_key for unit in all_units}
    skip_ids, unresolved_error_ids, memories, ok_by_parent, corrupt_checkpoint_bytes = sanitize_and_load_checkpoint(
        out_jsonl,
        retry_errors=args.retry_errors,
        read_only=args.dry_run,
        pack=pack,
        task_keys=task_keys if pack else None,
    )
    unresolved_error_ids.intersection_update(task_keys)
    total_discovered = len(all_units)
    resumed_skipped = sum(1 for u in all_units if u.unit_id in skip_ids)
    pending_units = [u for u in all_units if u.unit_id not in skip_ids]
    pending_before_run = len(pending_units)
    limited = args.limit > 0
    if limited:
        pending_units = pending_units[: args.limit]
    deferred_by_limit = pending_before_run - len(pending_units)

    if args.dry_run:
        exit_code = 2 if unresolved_error_ids and not args.retry_errors else 0
        summary = {
            "schema": "gpu_kit_cloud_batch_summary_v1",
            "dry_run": True,
            "input_mode": mode,
            "pack_id": pack_id,
            "total_units": total_discovered,
            "resumed_skipped": resumed_skipped,
            "unresolved_errors": len(unresolved_error_ids),
            "pending_units": len(pending_units),
            "deferred_by_limit": deferred_by_limit,
            "corrupt_checkpoint_bytes": corrupt_checkpoint_bytes,
            "stripped_corrupt_tail_bytes": 0,
            "accounting_residual": 0,
            "exit_code": exit_code,
        }
        return exit_code, summary

    log_info(
        f"Mode={mode} | total_units={total_discovered} | resumed_done={resumed_skipped} "
        f"| pending_now={len(pending_units)} | stripped_corrupt_tail_bytes={corrupt_checkpoint_bytes}"
    )

    # 3. Initialize llama-server Watchdog & verify initial /health + 1-token GBNF canary
    watchdog = LlamaServerWatchdog(
        base_url=args.server_url,
        runtime_dir=args.runtime_dir.resolve(),
        restart_cmd=args.server_restart_cmd,
        pid_file=args.server_pid_file.resolve() if args.server_pid_file else None,
        log_file=None,
        startup_timeout_s=args.server_startup_timeout,
        max_restarts=args.max_server_restarts,
    )
    watchdog.backend = args.backend

    if pending_units:
        watchdog.ensure_healthy(run_canary=True)

    # 4. Deadman stall monitor thread (protects overnight AutoDL GPU billing if kernel hangs)
    last_progress_lock = threading.Lock()
    last_progress_ts = time.monotonic()
    stop_deadman = threading.Event()
    deadman_tripped_reason: list[str] = []

    def _touch_progress() -> None:
        nonlocal last_progress_ts
        with last_progress_lock:
            last_progress_ts = time.monotonic()

    def _deadman_loop() -> None:
        stall_s = float(args.stall_timeout_minutes) * 60.0
        wall_s = float(args.max_wallclock_minutes) * 60.0
        while not stop_deadman.wait(timeout=5.0):
            now = time.monotonic()
            with last_progress_lock:
                idle_s = now - last_progress_ts
            if stall_s > 0 and idle_s > stall_s:
                reason = f"DEADMAN_STALL_TIMEOUT_{args.stall_timeout_minutes}M"
                deadman_tripped_reason.append(reason)
                log_err(f"{reason}: No unit progress for {idle_s:.1f}s! Reaping wedged llama-server...")
                watchdog.stop_server()
                if args.auto_shutdown and args.shutdown_on_fatal:
                    trigger_autodl_shutdown(
                        reason=reason,
                        summary_path=summary_path,
                        grace_seconds=args.shutdown_grace_seconds,
                        simulate=args.simulate_shutdown,
                    )
                return
            if wall_s > 0 and (now - t_batch_start) > wall_s:
                reason = f"MAX_WALLCLOCK_EXCEEDED_{args.max_wallclock_minutes}M"
                deadman_tripped_reason.append(reason)
                log_err(f"{reason}: Wall-clock budget reached; stopping server...")
                watchdog.stop_server()
                return

    deadman_thread: threading.Thread | None = None
    if pending_units and (args.stall_timeout_minutes > 0 or args.max_wallclock_minutes > 0):
        deadman_thread = threading.Thread(target=_deadman_loop, name="deadman-watchdog", daemon=True)
        deadman_thread.start()

    newly_succeeded = 0
    isolated_errors = 0
    consecutive_ok = 0
    total_tokens_used: int | None = 0
    fatal_abort_reason: str | None = None

    try:
        for idx, unit in enumerate(pending_units, start=1):
            if deadman_tripped_reason:
                fatal_abort_reason = deadman_tripped_reason[0]
                break

            if args.health_interval > 0 and idx > 1 and (idx % args.health_interval == 0):
                watchdog.ensure_healthy(run_canary=False)

            mem = memories.setdefault(unit.parent_id, DocumentEntityMemory()) if unit.mode == "long_doc" else None
            t_u0 = time.perf_counter()
            measurements = UnitMeasurements()
            try:
                validated = extract_unit_with_recovery(
                    unit,
                    watchdog=watchdog,
                    default_schema=active_schema,
                    memory=mem,
                    max_output_tokens=args.max_output_tokens,
                    timeout_s=args.timeout,
                    measurements=measurements,
                )
            except ServerUnavailableError as srv_fatal:
                fatal_abort_reason = f"SERVER_UNAVAILABLE:{srv_fatal}"
                log_err(f"Fatal llama-server failure at unit '{unit.unit_id}': {srv_fatal}")
                break
            except Exception as unit_err:
                error = f"{type(unit_err).__name__}: {unit_err}"
            else:
                error = None

            elapsed_s = round(time.perf_counter() - t_u0, 3)
            stats = measurements.metrics()
            toks = stats["tokens_total"]
            total_tokens_used = total_tokens_used + toks if total_tokens_used is not None and toks is not None else None
            record = {
                "schema": SCHEMA_RECORD_TAG,
                "status": "error" if error else "ok",
                "input_mode": unit.mode,
                "corpus_type": unit.corpus_type,
                "unit_id": unit.unit_id,
                "event_id": unit.parent_id,
                "parent_id": unit.parent_id,
                "chunk_idx": unit.chunk_idx,
                "section_path": unit.section_path,
                "page_range": unit.page_range,
                **(pack.row_identity(unit.task_key) if pack else {"pack_id": None, "task_key": None}),
                "quant_id": watchdog.quant_id,
                "elapsed_s": elapsed_s,
                "attempts": measurements.attempts,
                "extracted_at_utc": utc_now_iso(),
                "raw_model_output": measurements.raw_model_output,
                **stats,
            }
            if error:
                record["error"] = error
                append_jsonl_fsync(out_jsonl, record)
                unresolved_error_ids.add(unit.unit_id)
                isolated_errors += 1
                consecutive_ok = 0
                log_warn(f"[{idx}/{len(pending_units)}] ISOLATED_ERROR unit={unit.unit_id}: {error}")
            else:
                if mem is not None:
                    mem.update(unit.chunk_idx, unit.section_path, validated)
                record.update({
                    "epistemic_modality": validated.get("epistemic_modality")
                    or ("DOCTRINAL_CAPABILITY" if unit.mode == "long_doc" else "OBSERVED_EVENT"),
                    "occurred_date": unit.occurred_date,
                    "model": measurements.responses[-1].model,
                    "model_sha256": watchdog.shard1_sha256,
                    "result": validated,
                })
                append_jsonl_fsync(out_jsonl, record)
                unresolved_error_ids.discard(unit.unit_id)
                ok_by_parent.setdefault(unit.parent_id, []).append(record)
                newly_succeeded += 1
                consecutive_ok += 1
                watchdog.note_unit_success(consecutive_ok)
                log_info(
                    f"[{idx}/{len(pending_units)}] OK unit={unit.unit_id} "
                    f"toks={toks} attempts={measurements.attempts} elapsed={elapsed_s}s"
                )
            _touch_progress()
    finally:
        stop_deadman.set()
        if args.stop_server_on_exit or args.auto_shutdown:
            watchdog.stop_server()

    # 5. Materialize report-level reduced graphs in long_doc mode
    reduced_docs_written = 0
    reduced_out_path: pathlib.Path | None = None
    if mode == "long_doc" and ok_by_parent:
        chunk_task_keys: dict[str, list[str | None]] = {}
        if pack:
            for unit in all_units:
                chunk_task_keys.setdefault(unit.parent_id, []).append(unit.task_key)
        reduced_out_path = (
            args.reduced_output.resolve()
            if args.reduced_output
            else out_jsonl.with_name(out_jsonl.stem + ".reduced_docs.jsonl")
        )
        tmp_red = reduced_out_path.with_name(f"{reduced_out_path.name}.{os.getpid()}.tmp")
        with tmp_red.open("w", encoding="utf-8", newline="\n") as rfh:
            for doc_id in sorted(ok_by_parent):
                reduced_obj = reduce_long_document_chunks(doc_id, ok_by_parent[doc_id])
                if pack:
                    doc_task_key = pack.task_key({"doc_id": doc_id, "chunk_task_keys": chunk_task_keys[doc_id]})
                    reduced_obj.update(pack.row_identity(doc_task_key))
                else:
                    reduced_obj.update(pack_id=None, task_key=None)
                rfh.write(sanitize_utf8(json.dumps(reduced_obj, ensure_ascii=False)) + "\n")
                reduced_docs_written += 1
            rfh.flush()
            os.fsync(rfh.fileno())
        tmp_red.replace(reduced_out_path)
        log_info(f"Wrote {reduced_docs_written} report-level reduced document graphs to {reduced_out_path}")

    # 6. Zero-Loss Accounting Reconciliation Ledger
    unprocessed_due_to_abort = len(pending_units) - newly_succeeded - isolated_errors
    accounted_total = resumed_skipped + newly_succeeded + isolated_errors + deferred_by_limit + unprocessed_due_to_abort
    residual = total_discovered - accounted_total
    remaining_pending = deferred_by_limit + unprocessed_due_to_abort
    incomplete_slice = newly_succeeded < min(args.limit, pending_before_run) if limited else remaining_pending > 0

    exit_code = 2 if (fatal_abort_reason is not None or residual or unresolved_error_ids or incomplete_slice) else 0
    summary = {
        "schema": "gpu_kit_cloud_batch_summary_v1",
        "runner_version": RUNNER_VERSION,
        "completed_at_utc": utc_now_iso(),
        "elapsed_batch_s": round(time.monotonic() - t_batch_start, 3),
        "input_mode": mode,
        "pack_id": pack_id,
        "input_path": str(input_path),
        "output_jsonl": str(out_jsonl),
        "reduced_docs_jsonl": str(reduced_out_path) if reduced_out_path else None,
        "reduced_docs_written": reduced_docs_written,
        "quant_id": watchdog.quant_id,
        "model_sha256": watchdog.shard1_sha256,
        "total_units": total_discovered,
        "resumed_skipped": resumed_skipped,
        "pending_before_run": pending_before_run,
        "remaining_pending": remaining_pending,
        "newly_succeeded": newly_succeeded,
        "isolated_errors": isolated_errors,
        "unresolved_errors": len(unresolved_error_ids),
        "deferred_by_limit": deferred_by_limit,
        "unprocessed_due_to_abort": unprocessed_due_to_abort,
        "accounting_residual": residual,
        "stripped_corrupt_tail_bytes": corrupt_checkpoint_bytes,
        "total_tokens_used": total_tokens_used,
        "server_restarts_lifetime": watchdog.total_restarts_lifetime,
        "fatal_abort_reason": fatal_abort_reason,
        "exit_code": exit_code,
    }
    atomic_write_json(summary_path, summary)
    log_info(
        f"Batch summary persisted to {summary_path} | succeeded={newly_succeeded} "
        f"resumed={resumed_skipped} unresolved_errors={len(unresolved_error_ids)} residual={residual}"
    )

    # 7. Optional AutoDL Auto-Shutdown to control GPU costs
    should_shutdown = args.auto_shutdown and (fatal_abort_reason is None or args.shutdown_on_fatal)
    if should_shutdown:
        reason = fatal_abort_reason or ("BATCH_FINISHED_CLEANLY" if exit_code == 0 else "BATCH_INCOMPLETE")
        trigger_autodl_shutdown(
            reason=reason,
            summary_path=summary_path,
            grace_seconds=args.shutdown_grace_seconds,
            simulate=args.simulate_shutdown,
        )

    return exit_code, summary


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    try:
        code, summary = run_batch(args)
    except (PackManifestError, CheckpointIdentityError, RuntimeMetadataError) as exc:
        code = 2
        if not args.dry_run:
            log_err(str(exc))
            return code
        summary = {"dry_run": True, "exit_code": code, "error": str(exc)}
    if args.dry_run:
        print(json.dumps(summary))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
