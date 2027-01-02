"""V12.2 bilingual context-only NAME guard (ONNX companion head).

Proposes uncovered English and Cantonese name candidates, scores each candidate's
context-only `[MASK]` slot embedding (mean of the last 4 hidden states of the
already-loaded frozen `hfl/chinese-roberta-wwm-ext` encoder) with the published
3-seed FP32 ONNX head (`jevlike_pii_name_guard_v122.onnx`), and adds spans whose
probability meets the out-of-fold locked threshold (`0.98`).
"""
from __future__ import annotations

import contextlib
import hashlib
import re
import sys
import time
from pathlib import Path

from mask_config import ROOT
from mask_spans import _sanitize_surrogates

NAME_GUARD_TAG = "jevlike-pii-mask-v12.2"
NAME_GUARD_ASSET = "jevlike_pii_name_guard_v122.onnx"
NAME_GUARD_SHA256 = "063865f3a4dc01ff8d4778f08e167da0dab3f98e9958ee93bc1fc01aa84c801d"
DEFAULT_NAME_GUARD_ONNX = ROOT / "models" / NAME_GUARD_ASSET
DEFAULT_NAME_GUARD_THRESHOLD = 0.98
_NAME_GUARD_EMBED_DIM = 768
_NAME_GUARD_LAYERS = 4
_NAME_GUARD_SIDE_TOKENS = 60
_NAME_GUARD_BATCH = 16

# Common Hong Kong / Cantonese surnames (matches v121_name_guard / v122_desktop_train).
SURNAMES = (
    "陳林黃張李王吳劉蔡楊許鄭謝郭洪曾邱廖賴徐周葉蘇莊呂江何蕭羅高潘簡朱鍾游彭詹胡施沈余盧梁趙顏柯翁魏孫戴范方宋鄧杜傅侯曹薛丁卓馬阮董唐溫藍蔣石古紀姚連馮歐程湯黃田康姜白汪鄒尤巫鐘黎涂龔嚴韓袁金童陸夏柳邵"
    "譚麥黎伍莫鄺韋竇錢陶孟雷賀倪殷羅畢郝萬段雷錢湯尹黎易常武喬賀賴龔文龐樊蘭殷施陶洪翟安顏倪嚴牛溫蘆季俞章魯葛伍韋申尤畢聶叢焦向柳邢路岳齊沿梅莫莊辛管祝左塗谷祁時舒耿牟卜路詹關苗凌費紀甄成屈鮑靳"
)

NON_NAMES = frozenset(
    {
        "本人", "自己", "對方", "客戶", "客服", "職員", "經理", "主任", "先生", "小姐",
        "女士", "太太", "師傅", "姑娘", "醫生", "老師", "同事", "朋友", "同學", "家人",
        "屋企", "阿媽", "阿爸", "阿婆", "阿公", "細佬", "家姐", "大佬", "老婆", "老公",
        "表哥", "表姐", "老友", "老竇", "媽咪", "銀行", "公司", "政府", "警方", "警察",
        "海關", "入境", "郵政", "快遞", "平台", "系統", "中心", "部門", "機構", "商戶",
        "供應", "財務", "會計", "保安", "管理", "負責", "聯絡", "收款", "收件", "轉帳",
        "過數", "入數", "核實", "確認", "取消", "查詢", "通知", "提醒", "警告", "短訊",
        "電話", "手機", "號碼", "戶口", "帳戶", "賬戶", "密碼", "卡號", "地址", "連結",
        "網站", "網頁", "程式", "軟件", "附件", "發票", "單據", "收據", "包裹", "快件",
        "訂單", "編號", "型號", "場次", "班次", "路線", "展品", "戲票", "門票", "書號",
        "安全", "監管", "指定", "託管", "官方", "私人", "個人", "原有", "原本", "以前",
        "之前", "之後", "普通", "正常", "異常", "可疑", "陌生", "虛構", "真實", "未知",
        "香港", "九龍", "新界", "深圳", "廣州", "澳門", "台灣", "英國", "美國", "日本",
        "邊個", "乜嘢", "咩人", "呢個", "嗰個", "人哋", "大家", "所有", "其他", "唔好",
        "唔係", "冇變", "知道", "明白", "收到", "多謝", "唔該", "麻煩", "請問", "你好",
        "早晨", "晚安", "拜拜", "再見", "開會", "返工", "收工", "放假", "食飯", "飲茶",
        "睇戲", "行山", "買嘢", "送貨", "取件", "付款", "退款", "賠償", "理賠", "保證",
    }
)

NON_NAME_CHAR = re.compile(r"[你我佢邊乜咩呢嗰係唔冇喺嘅咗緊過埋晒啲呀啦嘛囉喎㗎嗎呢吧哦唉嘩]")
CAND_ZH = re.compile(rf"(?:[{SURNAMES}][\u4e00-\u9fff]{{1,2}}|阿[\u4e00-\u9fff])")
CAND_EN = re.compile(
    r"(?<![A-Za-z0-9_])[A-Z][a-z]{1,24}(?:[ \t]+[A-Z][a-z]{1,24}){0,2}(?![A-Za-z0-9_])"
)


def propose_name_candidates(text: str) -> list[tuple[int, int]]:
    """Propose non-duplicate (start, end) Python character spans for English & Cantonese names."""
    out: list[tuple[int, int]] = []
    seen: set[tuple[int, int]] = set()
    for match in CAND_EN.finditer(text):
        key = (match.start(), match.end())
        if key not in seen:
            seen.add(key)
            out.append(key)
    for match in CAND_ZH.finditer(text):
        word = match.group(0)
        if word in NON_NAMES or NON_NAME_CHAR.search(word):
            continue
        ends = [match.end(), match.start() + 2] if len(word) == 3 and not word.startswith("阿") else [match.end()]
        for end in ends:
            sub = text[match.start() : end]
            if sub in NON_NAMES or NON_NAME_CHAR.search(sub):
                continue
            key = (match.start(), end)
            if key not in seen:
                seen.add(key)
                out.append(key)
    return sorted(out)


def _utf16_bounds(text: str) -> list[int]:
    bounds = [0]
    for ch in text:
        bounds.append(bounds[-1] + 1 + (ord(ch) > 65535))
    return bounds


def _is_fully_covered(a: int, b: int, bounds: list[int], spans: list[dict]) -> bool:
    if not spans:
        return False
    for idx in range(a, b):
        pos = bounds[idx]
        if not any(s["start"] <= pos < s["end"] for s in spans):
            return False
    return True


def _add_utf16_name_spans(
    text: str,
    spans: list[dict],
    proposals: list[tuple[int, int]],
    bounds: list[int],
) -> list[dict]:
    if not proposals:
        return sorted(spans, key=lambda item: (item["start"], item["end"]))

    existing_other = [s for s in spans if s.get("label") != "name"]
    existing_name = [dict(s) for s in spans if s.get("label") == "name"]

    length = len(text)
    other_covered = [False] * length
    if existing_other:
        for idx in range(length):
            pos = bounds[idx]
            if any(s["start"] <= pos < s["end"] for s in existing_other):
                other_covered[idx] = True

    accepted = [False] * length
    for a, b in proposals:
        for idx in range(max(0, a), min(length, b)):
            if not other_covered[idx]:
                accepted[idx] = True

    new_name_spans: list[dict] = []
    idx = 0
    while idx < length:
        if not accepted[idx]:
            idx += 1
            continue
        start_i = idx
        while idx < length and accepted[idx]:
            idx += 1
        end_i = idx
        while start_i < end_i and text[start_i].isspace():
            start_i += 1
        while end_i > start_i and text[end_i - 1].isspace():
            end_i -= 1
        if start_i < end_i:
            new_name_spans.append({"start": bounds[start_i], "end": bounds[end_i], "label": "name"})

    merged_name: list[dict] = []
    for span in sorted(existing_name + new_name_spans, key=lambda item: (item["start"], item["end"])):
        if merged_name and span["start"] <= merged_name[-1]["end"]:
            if span["end"] > merged_name[-1]["end"]:
                merged_name[-1]["end"] = span["end"]
        else:
            merged_name.append({"start": span["start"], "end": span["end"], "label": "name"})

    return sorted(existing_other + merged_name, key=lambda item: (item["start"], item["end"]))


def _resolve_special_token_ids(tokenizer) -> tuple[int, int, int, int]:
    cls_id = getattr(tokenizer, "cls_token_id", None)
    mask_id = getattr(tokenizer, "mask_token_id", None)
    sep_id = getattr(tokenizer, "sep_token_id", None)
    pad_id = getattr(tokenizer, "pad_token_id", None)
    lookup = getattr(tokenizer, "token_to_id", None) or getattr(tokenizer, "convert_tokens_to_ids", None)
    if callable(lookup):
        if cls_id is None:
            cls_id = lookup("[CLS]")
        if mask_id is None:
            mask_id = lookup("[MASK]")
        if sep_id is None:
            sep_id = lookup("[SEP]")
        if pad_id is None:
            pad_id = lookup("[PAD]")
    if cls_id is None or mask_id is None or sep_id is None:
        raise ValueError("tokenizer does not define [CLS], [MASK], and [SEP] token IDs")
    return int(cls_id), int(mask_id), int(sep_id), int(pad_id or 0)


def _encode_no_special(tokenizer, text: str) -> list[int]:
    if not text:
        return []
    if hasattr(tokenizer, "encode_ids"):
        return list(tokenizer.encode_ids(text))
    return list(tokenizer.encode(text, add_special_tokens=False))


def _estimate_entries_cost(entries: list[dict], sec_per_token: float) -> float:
    by_width = sorted(entries, key=lambda item: item["width"])
    total = 0.0
    for start in range(0, len(by_width), _NAME_GUARD_BATCH):
        chunk = by_width[start : start + _NAME_GUARD_BATCH]
        total += len(chunk) * chunk[-1]["width"] * sec_per_token
    return total


def _build_unique_entries(
    safe_texts: list[str],
    spans_list: list[list[dict]],
    bounds_list: list[list[int]],
    tokenizer,
) -> tuple[list[dict], int]:
    cls_id, mask_id, sep_id, _pad_id = _resolve_special_token_ids(tokenizer)
    by_context: dict[tuple[tuple[int, ...], tuple[int, ...]], dict] = {}
    total_raw = 0

    for msg_idx, (safe_text, spans, bounds) in enumerate(zip(safe_texts, spans_list, bounds_list, strict=True)):
        if not safe_text:
            continue
        proposals = propose_name_candidates(safe_text)
        max_end_by_start: dict[int, int] = {}
        for a, b in proposals:
            if b > max_end_by_start.get(a, -1):
                max_end_by_start[a] = b
        for a, b in proposals:
            if _is_fully_covered(a, b, bounds, spans):
                continue
            total_raw += 1
            lt = tuple(_encode_no_special(tokenizer, safe_text[:a])[-_NAME_GUARD_SIDE_TOKENS:])
            rt = tuple(_encode_no_special(tokenizer, safe_text[b:])[:_NAME_GUARD_SIDE_TOKENS])
            is_secondary = 0 if b == max_end_by_start[a] else 1
            priority = (-msg_idx, is_secondary, a, -(b - a))
            ctx_key = (lt, rt)
            entry = by_context.get(ctx_key)
            if entry is None:
                seq = [cls_id, *lt, mask_id, *rt, sep_id]
                by_context[ctx_key] = {
                    "seq": seq,
                    "mid": len(lt) + 1,
                    "width": len(seq),
                    "priority": priority,
                    "owners": [(msg_idx, a, b)],
                }
            else:
                if priority < entry["priority"]:
                    entry["priority"] = priority
                entry["owners"].append((msg_idx, a, b))

    ordered = sorted(by_context.values(), key=lambda item: (item["priority"], item["width"]))
    return ordered, total_raw


def _select_entries_within_budget(
    ordered: list[dict],
    *,
    deadline: float | None,
    sec_per_token: float | None,
) -> tuple[list[dict], bool]:
    if deadline is None:
        return ordered, False
    remaining = deadline - time.monotonic()
    if remaining <= 0.0:
        return [], bool(ordered)
    if sec_per_token is None or sec_per_token <= 0.0:
        return ordered, False
    selected: list[dict] = []
    for entry in ordered:
        trial = [*selected, entry]
        if _estimate_entries_cost(trial, sec_per_token) <= remaining:
            selected.append(entry)
        elif not selected:
            return [], True
    return selected, len(selected) < len(ordered)


def _extract_slot_embeddings(
    pairs_or_entries: list,
    encoder,
    tokenizer,
    device=None,
    *,
    lock=None,
    deadline: float | None = None,
    sec_per_token: float | None = None,
):
    import numpy as np

    if not pairs_or_entries:
        return np.zeros((0, _NAME_GUARD_EMBED_DIM), dtype=np.float32), []

    cls_id, mask_id, sep_id, pad_id = _resolve_special_token_ids(tokenizer)
    is_onnx_encoder = hasattr(encoder, "session") and hasattr(encoder, "feature_mode")

    if isinstance(pairs_or_entries[0], dict):
        ordered = pairs_or_entries
    else:
        ordered = []
        for idx, (left, right) in enumerate(pairs_or_entries):
            lt = _encode_no_special(tokenizer, left)[-_NAME_GUARD_SIDE_TOKENS:]
            rt = _encode_no_special(tokenizer, right)[:_NAME_GUARD_SIDE_TOKENS]
            seq = [cls_id, *lt, mask_id, *rt, sep_id]
            ordered.append(
                {
                    "seq": seq,
                    "mid": len(lt) + 1,
                    "width": len(seq),
                    "priority": (idx,),
                    "owners": [(0, idx, idx)],
                }
            )

    selected, pre_truncated = _select_entries_within_budget(
        ordered,
        deadline=deadline,
        sec_per_token=sec_per_token,
    )
    if not selected:
        if pre_truncated:
            print(
                f"[WARN] V12.2 name guard stopped after 0/{len(ordered)} unique candidates "
                "to stay within the mask time budget",
                file=sys.stderr,
                flush=True,
            )
        return np.zeros((0, _NAME_GUARD_EMBED_DIM), dtype=np.float32), []

    packed = sorted(selected, key=lambda item: item["width"])
    chunks = []
    scored_entries: list[dict] = []
    stopped_early = pre_truncated

    for start in range(0, len(packed), _NAME_GUARD_BATCH):
        if deadline is not None and time.monotonic() >= deadline:
            stopped_early = True
            break
        batch = packed[start : start + _NAME_GUARD_BATCH]
        seqs = [item["seq"] for item in batch]
        mids = [item["mid"] for item in batch]
        width = max(len(seq) for seq in seqs)
        ids = np.full((len(seqs), width), pad_id, dtype=np.int64)
        mask = np.zeros((len(seqs), width), dtype=np.int64)
        for row, seq in enumerate(seqs):
            ids[row, : len(seq)] = seq
            mask[row, : len(seq)] = 1

        guard_ctx = lock if lock is not None else contextlib.nullcontext()
        if is_onnx_encoder:
            if (
                getattr(encoder, "feature_mode", None) != "concat"
                or int(getattr(encoder, "feature_layers", 0)) != _NAME_GUARD_LAYERS
            ):
                raise ValueError(
                    "V12.2 name guard requires a 4-layer concat encoder "
                    f"(got feature_mode={getattr(encoder, 'feature_mode', None)!r}, "
                    f"feature_layers={getattr(encoder, 'feature_layers', None)!r})"
                )
            with guard_ctx:
                raw = np.asarray(encoder(ids, mask), dtype=np.float32)
            expected_dim = _NAME_GUARD_LAYERS * _NAME_GUARD_EMBED_DIM
            if raw.ndim != 3 or raw.shape[-1] != expected_dim:
                raise ValueError(
                    f"V12.2 name guard expected encoder output dim {expected_dim}, got shape {raw.shape}"
                )
            emb = np.empty((len(seqs), _NAME_GUARD_EMBED_DIM), dtype=np.float32)
            for row, mid in enumerate(mids):
                emb[row] = raw[row, mid].reshape(_NAME_GUARD_LAYERS, _NAME_GUARD_EMBED_DIM).mean(axis=0)
            chunks.append(emb)
        else:
            import torch

            with guard_ctx, torch.no_grad():
                ids_t = torch.from_numpy(ids).to(device)
                mask_t = torch.from_numpy(mask).to(device)
                out = encoder(
                    input_ids=ids_t,
                    attention_mask=mask_t,
                    output_hidden_states=True,
                )
                hidden_states = getattr(out, "hidden_states", None)
                if not hidden_states or len(hidden_states) < _NAME_GUARD_LAYERS:
                    raise ValueError("encoder did not return last 4 hidden states for V12.2 name guard")
                layers = list(hidden_states)[-_NAME_GUARD_LAYERS:]
                row_idx = list(range(len(seqs)))
                pooled = torch.stack([layer[row_idx, mids].float() for layer in layers], dim=0).mean(dim=0)
                emb = pooled.detach().cpu().numpy().astype(np.float32, copy=False)
                if emb.shape != (len(seqs), _NAME_GUARD_EMBED_DIM):
                    raise ValueError(
                        f"V12.2 name guard expected embedding dim {_NAME_GUARD_EMBED_DIM}, got shape {emb.shape}"
                    )
                chunks.append(emb)
        scored_entries.extend(batch)

    if stopped_early:
        print(
            f"[WARN] V12.2 name guard stopped after {len(scored_entries)}/{len(ordered)} unique candidates "
            "to stay within the mask time budget",
            file=sys.stderr,
            flush=True,
        )
    if not chunks:
        return np.zeros((0, _NAME_GUARD_EMBED_DIM), dtype=np.float32), []
    return np.concatenate(chunks, axis=0), scored_entries


class OnnxNameGuard:
    """Runs the V12.2 FP32 ONNX bilingual context-only name guard."""

    def __init__(self, session, threshold: float = DEFAULT_NAME_GUARD_THRESHOLD, path: Path | None = None):
        self.session = session
        self.threshold = float(threshold)
        self.path = path

    def score_embeddings(self, embeddings):
        import numpy as np

        arr = np.asarray(embeddings, dtype=np.float32)
        if arr.size == 0:
            return np.zeros((0,), dtype=np.float32)
        probs = self.session.run(["prob"], {"slot_emb": arr})[0]
        return np.asarray(probs, dtype=np.float32).reshape(-1)

    def augment_spans_batch(
        self,
        texts: list[str],
        spans_list: list[list[dict]],
        encoder,
        tokenizer,
        device=None,
        *,
        lock=None,
        deadline: float | None = None,
        sec_per_token: float | None = None,
    ) -> list[list[dict]]:
        if not texts:
            return spans_list

        safe_texts = [_sanitize_surrogates("" if t is None else str(t)) for t in texts]
        bounds_list = [_utf16_bounds(t) for t in safe_texts]
        entries, _total_raw = _build_unique_entries(safe_texts, spans_list, bounds_list, tokenizer)

        if not entries:
            return spans_list

        embeddings, scored_entries = _extract_slot_embeddings(
            entries,
            encoder,
            tokenizer,
            device=device,
            lock=lock,
            deadline=deadline,
            sec_per_token=sec_per_token,
        )
        if not scored_entries:
            return spans_list
        probs = self.score_embeddings(embeddings)

        accepted_by_msg: dict[int, list[tuple[int, int]]] = {}
        for entry, prob in zip(scored_entries, probs, strict=True):
            if float(prob) >= self.threshold:
                for msg_idx, a, b in entry["owners"]:
                    accepted_by_msg.setdefault(msg_idx, []).append((a, b))

        if not accepted_by_msg:
            return spans_list

        out: list[list[dict]] = []
        for msg_idx, (safe_text, spans, bounds) in enumerate(zip(safe_texts, spans_list, bounds_list, strict=True)):
            accepted = accepted_by_msg.get(msg_idx)
            if not accepted:
                out.append(spans)
            else:
                out.append(_add_utf16_name_spans(safe_text, spans, accepted, bounds))
        return out


def verify_name_guard_sha256(path: Path, expected_sha256: str = NAME_GUARD_SHA256) -> str:
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if expected_sha256 and digest != expected_sha256:
        raise ValueError(
            f"V12.2 name guard SHA-256 mismatch for {path}: got {digest}, expected {expected_sha256}"
        )
    return digest


def load_name_guard_onnx(
    path: Path,
    *,
    threads: int = 1,
    threshold: float = DEFAULT_NAME_GUARD_THRESHOLD,
    verify_sha256: bool = True,
) -> OnnxNameGuard:
    if not path.is_file():
        raise FileNotFoundError(
            f"搵唔到 V12.2 姓名保護 ONNX 模型：{path}。請執行 scripts/download_pii_mask_ckpt.sh，或檢查 JEVLIKE_NAME_GUARD_ONNX。\n"
            f"V12.2 name guard ONNX not found: {path}. Run scripts/download_pii_mask_ckpt.sh or check JEVLIKE_NAME_GUARD_ONNX."
        )
    if verify_sha256:
        verify_name_guard_sha256(path)
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = max(1, int(threads))
    opts.inter_op_num_threads = 1
    session = ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])
    return OnnxNameGuard(session, threshold=threshold, path=path)
