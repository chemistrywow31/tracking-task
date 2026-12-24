"""Token-set policy matcher with synonym expansion (`[decisions] matcher = "synonym"`).

Scores a query against each policy by the tokens the two share, field by field, each field
capped so one long text cannot dominate. A synonym hit counts for less than a direct hit, a
policy below `MIN_MATCH_SCORE` is dropped before any boost, and a `must_ask` policy that
clears the floor is lifted above the rest. Pure Python 3.9+ standard library.
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
from typing import Any

_ASCII_TOKEN_RE = re.compile(r"[a-z0-9_./:-]{2,}")
_ASCII_SPLIT_RE = re.compile(r"[_./:-]+")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")

CJK_MULTI_STOPWORDS: tuple[str, ...] = (
    "要不要",
    "有沒有",
    "是不是",
    "能不能",
    "可以嗎",
    "不要",
    "沒有",
    "是否",
    "可以",
    "怎麼",
    "如何",
    "一個",
    "目前",
    "之後",
    "以後",
    "幫我",
    "直接",
)
CJK_SINGLE_STOPWORDS: frozenset[str] = frozenset("的了是在要嗎呢跟與或把將這那有")

# Built-in synonym groups: generic engineering vocabulary only. `[decisions] synonym_groups` in
# factory.toml replaces them wholesale, and is where a deployment lists its own vendors, hosts and jargon.
DEFAULT_SYNONYM_GROUPS: tuple[tuple[str, ...], ...] = (
    ("雲端", "cloud", "saas", "上雲"),
    ("自架", "local", "selfhost", "self-host", "本機", "內網"),
    ("審查", "review", "pr"),
    ("測試", "test", "tests", "smoke", "驗證", "回歸"),
    ("合併", "merge", "squash"),
    ("打包", "package", "build", "交付"),
    ("部署", "deploy", "上線"),
    ("紅線", "secret", "secrets", "token", "key", "金鑰", "機密", "個資", "pii"),
    ("文案", "copy", "字句", "提示", "message"),
    ("開源", "oss", "public", "公開", "repo", "repos", "push", "推送"),
    ("正式環境", "prod", "production"),
    ("額度", "quota", "模型", "model", "引擎", "engine"),
    ("換手", "handoff", "context", "契約", "contract"),
    ("開案", "mvp", "新專案", "調研"),
    ("介面", "ui", "風格", "主題", "面板"),
)

MIN_MATCH_SCORE = 2.0
MUST_ASK_BOOST = 3.0


def build_synonym_map(groups: tuple[tuple[str, ...], ...] | None = None) -> dict[str, tuple[str, ...]]:
    mapping: dict[str, tuple[str, ...]] = {}
    for grp in groups or DEFAULT_SYNONYM_GROUPS:
        for tok in grp:
            merged = list(mapping.get(tok, ()))
            for peer in grp:
                if peer != tok and peer not in merged:
                    merged.append(peer)
            mapping[tok] = tuple(merged)
    return mapping


_DEFAULT_SYNONYM_MAP = build_synonym_map()


def extract_tokens_and_segments(
    text: str | None,
    synonym_map: dict[str, tuple[str, ...]] | None = None,
) -> tuple[set[str], set[str], list[str]]:
    """Return (direct_tokens, synonym_tokens, cjk_segments), deterministically."""
    raw = str(text or "").strip()
    if not raw:
        return set(), set(), []
    syn_map = _DEFAULT_SYNONYM_MAP if synonym_map is None else synonym_map

    direct: set[str] = set()
    cjk_segments: list[str] = []

    low = raw.lower()
    for match in _ASCII_TOKEN_RE.findall(low):
        cleaned = match.strip("_./:-")
        if len(cleaned) >= 2:
            direct.add(cleaned)
        parts = _ASCII_SPLIT_RE.split(cleaned)
        if len(parts) > 1:
            for part in parts:
                if len(part) >= 2:
                    direct.add(part)

    for run in _CJK_RUN_RE.findall(raw):
        if len(run) == 1:
            if run not in CJK_SINGLE_STOPWORDS:
                direct.add(run)
            continue

        work = run
        for sw in CJK_MULTI_STOPWORDS:
            if sw in work:
                work = work.replace(sw, " ")

        segs: list[str] = []
        for chunk in work.split():
            cur: list[str] = []
            for ch in chunk:
                if ch in CJK_SINGLE_STOPWORDS:
                    if cur:
                        segs.append("".join(cur))
                        cur = []
                else:
                    cur.append(ch)
            if cur:
                segs.append("".join(cur))

        has_multi = any(len(s) >= 2 for s in segs)
        for seg in segs:
            if len(seg) == 1:
                if not has_multi:
                    direct.add(seg)
                continue
            cjk_segments.append(seg)
            n = len(seg)
            for i in range(n - 1):
                direct.add(seg[i : i + 2])
            for i in range(n - 2):
                direct.add(seg[i : i + 3])

    synonyms: set[str] = set()
    for tok in direct:
        for peer in syn_map.get(tok, ()):
            if peer not in direct:
                synonyms.add(peer)

    return direct, synonyms, cjk_segments


def tokenize_query(
    text: str | None,
    *,
    expand_synonyms: bool = True,
    synonym_map: dict[str, tuple[str, ...]] | None = None,
) -> list[str]:
    """Bilingual (EN + CJK 2/3-gram) deterministic tokenizer with optional synonym expansion."""
    direct, synonyms, _ = extract_tokens_and_segments(text, synonym_map)
    if expand_synonyms:
        return sorted(direct | synonyms)
    return sorted(direct)


def find_similar_decisions(
    conn: sqlite3.Connection,
    *,
    scope: str,
    category: str,
    policy_code: str,
    topic: str,
    when_trigger: str,
    decision: str,
    exclude_id: str | None = None,
) -> list[dict[str, Any]]:
    """Active policies in the same scope and category that look like the one about to be stored."""
    rows = conn.execute(
        "SELECT * FROM decisions WHERE status = 'active' AND scope = ? AND category = ? ORDER BY updated_at DESC",
        (scope, category),
    ).fetchall()
    new_toks, _, _ = extract_tokens_and_segments(f"{topic} {when_trigger} {decision}")
    new_when_toks, _, _ = extract_tokens_and_segments(when_trigger)
    code_norm = policy_code.strip().upper()
    similar: list[dict[str, Any]] = []
    for r in rows:
        if exclude_id and r["id"] == exclude_id:
            continue
        r_code = str(r["policy_code"] or "").strip().upper()
        if code_norm and r_code and code_norm == r_code:
            similar.append(
                {
                    "id": r["id"],
                    "policy_code": r["policy_code"] or "",
                    "topic": r["topic"],
                    "similarity": 1.0,
                    "reason": "same_policy_code",
                }
            )
            continue
        old_when_toks, _, _ = extract_tokens_and_segments(str(r["when_trigger"] or ""))
        if len(new_when_toks) >= 3 and len(old_when_toks) >= 3:
            w_inter = new_when_toks & old_when_toks
            w_union = new_when_toks | old_when_toks
            w_jaccard = len(w_inter) / len(w_union)
            if w_jaccard >= 0.70:
                similar.append(
                    {
                        "id": r["id"],
                        "policy_code": r["policy_code"] or "",
                        "topic": r["topic"],
                        "similarity": round(w_jaccard, 2),
                        "reason": "similar_when_trigger",
                    }
                )
                continue
        old_toks, _, _ = extract_tokens_and_segments(f"{r['topic']} {r['when_trigger']} {r['decision']}")
        if len(new_toks) < 2 or len(old_toks) < 2:
            continue
        inter = new_toks & old_toks
        if not inter:
            continue
        union = new_toks | old_toks
        jaccard = len(inter) / len(union)
        overlap = len(inter) / min(len(new_toks), len(old_toks))
        if jaccard >= 0.50 or (overlap >= 0.70 and len(inter) >= 3):
            similar.append(
                {
                    "id": r["id"],
                    "policy_code": r["policy_code"] or "",
                    "topic": r["topic"],
                    "similarity": round(max(jaccard, overlap), 2),
                    "reason": "high_token_overlap",
                }
            )
    similar.sort(key=lambda x: (-x["similarity"], x["id"]))
    return similar[:5]


def _clip_text(val: Any, max_len: int) -> str:
    s = str(val or "").strip()
    if len(s) <= max_len:
        return s
    return s[: max_len - 1] + "…"


def _compact_match_item(row: sqlite3.Row, score: float, *, defaults: tuple[str, str]) -> dict[str, Any]:
    default_authority, default_ttl = defaults
    return {
        "id": row["id"],
        "policy_code": str(row["policy_code"] or ""),
        "scope": row["scope"],
        "category": str(row["category"] or "general"),
        "authority": str(row["authority"] or default_authority),
        "ttl_class": str(row["ttl_class"] or default_ttl),
        "score": round(score, 2),
        "hit_count": int(row["hit_count"] or 0),
        "topic": _clip_text(row["topic"], 140),
        "when_trigger": _clip_text(row["when_trigger"], 200),
        "principle": _clip_text(row["principle"], 220),
        "default_action": _clip_text(row["default_action"] or row["decision"], 260),
        "exceptions": _clip_text(row["exceptions"], 180),
    }


def _score_field(
    field_text: str,
    direct_tokens: set[str],
    synonym_tokens: set[str],
    weight: float,
    cap: float,
    synonym_map: dict[str, tuple[str, ...]],
) -> tuple[float, set[str]]:
    if not field_text:
        return 0.0, set()
    field_toks, _, _ = extract_tokens_and_segments(field_text, synonym_map)
    if not field_toks:
        return 0.0, set()
    direct_hits = direct_tokens & field_toks
    syn_hits = synonym_tokens & field_toks
    score = len(direct_hits) * weight + len(syn_hits) * (weight * 0.6)
    return min(cap, score), direct_hits


def score_and_rank(
    rows: list[sqlite3.Row],
    raw_query: str,
    *,
    project_scopes: set[str],
    now: int,
    limit: int,
    synonym_map: dict[str, tuple[str, ...]],
    project_multiplier: float,
    seasonal_decay_days: int,
    seasonal_decay_factor: float,
    defaults: tuple[str, str],
) -> list[dict[str, Any]]:
    """Score every candidate row and return the compact top `limit` matches, best first."""
    direct_tokens, synonym_tokens, cjk_segments = extract_tokens_and_segments(raw_query, synonym_map)
    raw_query_low = raw_query.lower()
    default_authority, default_ttl = defaults

    scored: list[tuple[float, int, str, sqlite3.Row]] = []
    for row in rows:
        when_txt = str(row["when_trigger"] or "")
        topic_txt = str(row["topic"] or "")
        try:
            tags_list = json.loads(row["tags_json"] or "[]")
            tags_txt = " ".join(str(t) for t in tags_list) if isinstance(tags_list, list) else str(row["tags_json"] or "")
        except (ValueError, TypeError):
            tags_txt = str(row["tags_json"] or "")
        body_txt = " ".join(
            part
            for part in (
                str(row["principle"] or ""),
                str(row["default_action"] or ""),
                str(row["decision"] or ""),
            )
            if part
        )
        exc_txt = str(row["exceptions"] or "")

        s_when, h_when = _score_field(when_txt, direct_tokens, synonym_tokens, 4.0, 14.0, synonym_map)
        s_tags, h_tags = _score_field(tags_txt, direct_tokens, synonym_tokens, 3.5, 10.5, synonym_map)
        s_topic, h_topic = _score_field(topic_txt, direct_tokens, synonym_tokens, 3.0, 9.0, synonym_map)
        s_body, h_body = _score_field(body_txt, direct_tokens, synonym_tokens, 1.5, 6.0, synonym_map)
        s_exc, h_exc = _score_field(exc_txt, direct_tokens, synonym_tokens, 1.0, 3.0, synonym_map)

        base_score = s_when + s_tags + s_topic + s_body + s_exc

        # Exact policy_code named in the query
        pcode = str(row["policy_code"] or "").strip().lower()
        if pcode and pcode in direct_tokens:
            base_score += 10.0

        # Exact substring bonus in when_trigger / topic
        wt_low = f"{when_txt} {topic_txt}".lower()
        exact_hit = False
        if len(raw_query_low) >= 2 and raw_query_low in wt_low:
            exact_hit = True
        else:
            for seg in cjk_segments:
                if len(seg) >= 2 and seg in wt_low:
                    exact_hit = True
                    break
        if exact_hit:
            base_score += 3.0

        # Coverage bonus rewards matching a larger share of direct query tokens
        matched_direct = h_when | h_tags | h_topic | h_body | h_exc
        if direct_tokens and matched_direct:
            base_score += 2.0 * (len(matched_direct) / len(direct_tokens))

        score = base_score
        if project_scopes and row["scope"] in project_scopes:
            score *= project_multiplier

        if str(row["ttl_class"] or default_ttl) == "seasonal":
            ref_ts = max(int(row["last_hit_at"] or 0), int(row["updated_at"] or 0))
            if (now - ref_ts) > seasonal_decay_days * 86400:
                score *= seasonal_decay_factor

        # Minimum match threshold BEFORE the must_ask boost and the activity tie-breaker
        if score < MIN_MATCH_SCORE:
            continue

        if str(row["authority"] or default_authority) == "must_ask":
            score += MUST_ASK_BOOST

        score += min(1.5, math.log1p(max(0, int(row["hit_count"] or 0))) * 0.4)

        scored.append((score, int(row["updated_at"] or 0), str(row["id"]), row))

    scored.sort(key=lambda item: (-item[0], -item[1], item[2]))
    return [_compact_match_item(r, sc, defaults=defaults) for sc, _, _, r in scored[:limit]]


def synthesize_verdict(
    top_matches: list[dict[str, Any]],
    project_scopes: set[str],
) -> tuple[str, str, dict[str, Any] | None]:
    """Return (verdict, reason, primary_policy) for the ranked matches."""
    if not top_matches:
        return "NO_MATCH_OR_CONFLICT", "no_matching_policy", None
    top_score = top_matches[0]["score"]
    must_ask_hits = [
        m
        for m in top_matches
        if m["authority"] == "must_ask"
        and ((project_scopes and m["scope"] in project_scopes) or m["score"] >= top_score * 0.55)
    ]
    if must_ask_hits:
        return "MUST_ASK", "must_ask_redline", must_ask_hits[0]
    if (
        len(top_matches) >= 2
        and top_matches[1]["score"] >= top_matches[0]["score"] * 0.85
        and top_matches[0]["authority"] != top_matches[1]["authority"]
        and top_matches[0]["scope"] == top_matches[1]["scope"]
    ):
        return "NO_MATCH_OR_CONFLICT", "conflicting_policies", None
    primary = top_matches[0]
    return str(primary["authority"]).upper(), "matched_policy", primary
