"""NIFTY 50 entry checklist — compact Excel-style sheet for the trading desk.

SSE pushes a raw ``feed`` dict (Redis + ticker book only — no REST per tick).
The web client evaluates the 11 rows and paints the spreadsheet UI.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import replace
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.domains import signal_engine_cache as cache
from app.domains.signal_engine import (
    SignalEngineConfig,
    SignalEngineService,
    _apply_quote_pct_map,
    _evaluate_rule,
    _find_quote_row,
    _format_target,
    _merge_option_iv,
    _pick_float,
    _tenant_key,
    stream_frame_from_cache,
)
from app.domains.signal_engine_yahoo import INDEX_KITE_SYMBOLS
from app.domains.signal_matrix import row_metric_id
from app.tenancy.context import TenantContext

NIFTY_SYMBOL = "NSE:NIFTY 50"
NIFTY_LABEL = "NIFTY 50"
SHEET_STREAM_INTERVAL_MS = 500

# Row order matches the operator Excel sheet.
NIFTY_ENTRY_SHEET_SPECS: tuple[dict[str, Any], ...] = (
    {
        "row": 1,
        "id": "adx",
        "label": "ADX",
        "feed_key": "adx",
        "rule": "lt",
        "target": 25,
        "gates_entry": True,
        "hint": "ADX(14) < 25",
    },
    {
        "row": 2,
        "id": "nifty_chg",
        "label": "NIFTY 50",
        "feed_key": "index_nifty_chg",
        "rule": "abs_lte",
        "target": 0.49,
        "gates_entry": True,
        "hint": "±0.49% vs prev close",
    },
    {
        "row": 3,
        "id": "banknifty_chg",
        "label": "BANKNIFTY",
        "feed_key": "index_banknifty_chg",
        "rule": "abs_lte",
        "target": 0.49,
        "gates_entry": True,
        "hint": "±0.49% vs prev close",
    },
    {
        "row": 4,
        "id": "sensex_chg",
        "label": "SENSEX",
        "feed_key": "index_sensex_chg",
        "rule": "abs_lte",
        "target": 0.49,
        "gates_entry": True,
        "hint": "±0.49% vs prev close",
    },
    {
        "row": 5,
        "id": "vix_chg",
        "label": "VIX chg",
        "feed_key": "vix_chg",
        "rule": "abs_lte",
        "target": 2.99,
        "gates_entry": True,
        "hint": "±2.99 pts vs session open",
    },
    {
        "row": 6,
        "id": "pcr",
        "label": "PCR",
        "feed_key": "pcr",
        "rule": "between",
        "target": 1.0,
        "target_high": 1.3,
        "gates_entry": True,
        "hint": "PCR 1.0 – 1.3",
    },
    {
        "row": 7,
        "id": "ivp",
        "label": "IV Percentile",
        "feed_key": "ivp",
        "rule": "lt",
        "target": 70,
        "gates_entry": True,
        "hint": "IVP < 70",
    },
    {
        "row": 8,
        "id": "ce",
        "label": "CE",
        "feed_key": "ce",
        "rule": "info",
        "target": 0,
        "gates_entry": False,
        "hint": "ATM CE premium",
    },
    {
        "row": 9,
        "id": "pe",
        "label": "PE",
        "feed_key": "pe",
        "rule": "info",
        "target": 0,
        "gates_entry": False,
        "hint": "ATM PE premium",
    },
    {
        "row": 10,
        "id": "iv_day_high",
        "label": "IV vs today high",
        "feed_key": "iv",
        "rule": "iv_below_day_high",
        "target": 0,
        "gates_entry": True,
        "hint": "IV < today's session high",
    },
    {
        "row": 11,
        "id": "oi_pct_chg",
        "label": "OI % Chg",
        "feed_key": "oi_pct_chg",
        "rule": "gt",
        "target": 50,
        "gates_entry": True,
        "hint": "FUT OI build > 50%",
    },
)

# Signal checklist metric id → sheet feed key (for Redis snapshot projection).
_CHECKLIST_FEED_BY_ID: dict[str, str] = {
    "chk_003": "adx",
    "chk_014": "index_nifty_chg",
    "chk_015": "index_sensex_chg",
    "chk_016": "index_banknifty_chg",
    "vix_chg": "vix_chg",
    "chk_008": "pcr",
    "chk_009": "ivp",
    "nifty_ce_pe": "ce",
    "chk_006": "iv",
    "oi_pct_chg": "oi_pct_chg",
}


def sheet_specs_for_client() -> list[dict[str, Any]]:
    """Serializable row rules for client-side evaluation."""
    return [dict(spec) for spec in NIFTY_ENTRY_SHEET_SPECS]


def _feed_from_frame_metrics(frame: dict[str, Any] | None) -> dict[str, Any]:
    feed: dict[str, Any] = {}
    if not isinstance(frame, dict):
        return feed
    metrics = frame.get("metrics")
    if not isinstance(metrics, list):
        return feed
    for row in metrics:
        if not isinstance(row, dict):
            continue
        mid = str(row.get("id") or "")
        fkey = _CHECKLIST_FEED_BY_ID.get(mid)
        if not fkey:
            continue
        val = row.get("value")
        if val is not None:
            feed[fkey] = val
    if feed.get("nifty_ltp") is None and frame.get("nifty_ltp") is not None:
        feed["nifty_ltp"] = frame["nifty_ltp"]
    if feed.get("atm") is None and frame.get("atm") is not None:
        feed["atm"] = frame["atm"]
    return feed


async def _overlay_book_feed(
    tenant_id: str,
    feed: dict[str, Any],
    *,
    ce_symbol: str = "",
    pe_symbol: str = "",
    fut_symbol: str = "",
) -> dict[str, Any]:
    """Ticker book overlay — never REST."""
    from app.domains.param_chart import _book_quotes, _quote_ltp

    symbols = list(
        dict.fromkeys(
            s
            for s in (
                NIFTY_SYMBOL,
                "NSE:NIFTY BANK",
                "BSE:SENSEX",
                "NSE:INDIA VIX",
                "NSE:INDIAVIX",
                ce_symbol,
                pe_symbol,
                fut_symbol,
            )
            if s
        )
    )
    quotes = await _book_quotes(tenant_id, symbols)
    if not quotes:
        return feed

    out = dict(feed)
    _apply_quote_pct_map(out, quotes, INDEX_KITE_SYMBOLS)

    spot_row = _find_quote_row(quotes, NIFTY_SYMBOL)
    if spot_row:
        ltp, _stale = _quote_ltp(spot_row, allow_previous_close=True)
        if ltp is not None:
            out["nifty_ltp"] = ltp

    ce_row = _find_quote_row(quotes, ce_symbol) if ce_symbol else None
    pe_row = _find_quote_row(quotes, pe_symbol) if pe_symbol else None
    if ce_row:
        ce_ltp, _ = _quote_ltp(ce_row, allow_previous_close=True)
        if ce_ltp is not None:
            out["ce"] = ce_ltp
    if pe_row:
        pe_ltp, _ = _quote_ltp(pe_row, allow_previous_close=True)
        if pe_ltp is not None:
            out["pe"] = pe_ltp

    iv = _merge_option_iv(ce_row, pe_row)
    if iv is not None:
        out["iv"] = iv
    if out.get("pcr") is None and ce_row and pe_row:
        ce_oi = _pick_float(ce_row, "oi", "open_interest")
        pe_oi = _pick_float(pe_row, "oi", "open_interest")
        if ce_oi and pe_oi and ce_oi > 0:
            out["pcr"] = round(pe_oi / ce_oi, 4)

    fut_row = _find_quote_row(quotes, fut_symbol) if fut_symbol else None
    if fut_row:
        oi = _pick_float(fut_row, "oi", "open_interest")
        if oi is not None:
            out["oi"] = oi

    for vix_sym in ("NSE:INDIA VIX", "NSE:INDIAVIX"):
        vix_row = _find_quote_row(quotes, vix_sym)
        if not vix_row:
            continue
        vix_ltp, _ = _quote_ltp(vix_row, allow_previous_close=True)
        if vix_ltp is None:
            continue
        out["india_vix"] = vix_ltp
        session_vix = await cache.get_session_value(tenant_id, "vix_session_open")
        if session_vix is not None:
            out["vix_chg"] = round(float(vix_ltp) - float(session_vix), 3)
        break

    return out


async def _overlay_row_caches(tenant_id: str, feed: dict[str, Any]) -> dict[str, Any]:
    """Tier-B Redis caches — no broker HTTP."""
    out = dict(feed)

    trend = await cache.get_metric(tenant_id, row_metric_id("trend", NIFTY_SYMBOL))
    if isinstance(trend, dict) and trend.get("adx") is not None:
        out["adx"] = trend["adx"]

    from app.domains.param_chart import _pe_trend_cache_id

    pe_sym = str(out.get("pe_symbol") or "")
    if pe_sym:
        pe_trend = await cache.get_metric(tenant_id, _pe_trend_cache_id(pe_sym))
        if isinstance(pe_trend, dict) and pe_trend.get("adx") is not None:
            out["adx"] = pe_trend["adx"]

    chain = await cache.get_metric(tenant_id, row_metric_id("option_chain", NIFTY_SYMBOL))
    if isinstance(chain, dict):
        for key in ("pcr", "ivp", "max_pain"):
            if out.get(key) is None and chain.get(key) is not None:
                out[key] = chain[key]

    atm_iv = await cache.get_metric(tenant_id, row_metric_id("atm_iv", NIFTY_SYMBOL))
    if out.get("iv") is None and atm_iv is not None:
        try:
            out["iv"] = float(atm_iv)
        except (TypeError, ValueError):
            pass

    aux = await cache.get_metric(tenant_id, "aux_quotes")
    if isinstance(aux, dict):
        for key in (
            "index_nifty_chg",
            "index_banknifty_chg",
            "index_sensex_chg",
            "vix_chg",
            "oi_pct_chg",
            "iv_day_high",
        ):
            if out.get(key) is None and aux.get(key) is not None:
                out[key] = aux[key]

    iv_high = await cache.get_session_value(
        tenant_id, f"iv_day_high:{NIFTY_SYMBOL}"
    )
    if iv_high is not None:
        try:
            current = float(out.get("iv") or 0)
            high = float(iv_high)
            out["iv_day_high"] = max(high, current) if current else high
            if current and current > high:
                await cache.set_session_value(
                    tenant_id, f"iv_day_high:{NIFTY_SYMBOL}", current
                )
                out["iv_day_high"] = current
        except (TypeError, ValueError):
            pass
    elif out.get("iv") is not None:
        out["iv_day_high"] = out["iv"]

    return out


def sheet_stream_revision(payload: dict[str, Any]) -> tuple[Any, ...]:
    """Coalesce identical SSE frames."""
    feed = payload.get("feed") if isinstance(payload.get("feed"), dict) else {}
    keys = tuple(sorted(NIFTY_ENTRY_SHEET_SPECS, key=lambda s: s["row"]))
    parts: list[Any] = []
    for spec in keys:
        fkey = str(spec.get("feed_key") or spec["id"])
        val = feed.get(fkey)
        parts.append(round(float(val), 4) if isinstance(val, (int, float)) else val)
    parts.append(payload.get("engine_enabled"))
    parts.append(payload.get("engine_computing"))
    digest = hashlib.sha256(json.dumps(parts, default=str).encode()).hexdigest()[:16]
    hist = payload.get("history") if isinstance(payload.get("history"), dict) else {}
    section_count = len(hist.get("sections") or [])
    return (digest, payload.get("computed_at_ms"), section_count)


async def build_sheet_stream_frame(
    tenant_id: str,
    *,
    ce_symbol: str = "",
    pe_symbol: str = "",
    fut_symbol: str = "",
) -> dict[str, Any]:
    """One SSE frame — Redis + ticker book only."""
    await cache.touch_watcher(tenant_id, instrument=NIFTY_SYMBOL)

    frame = await stream_frame_from_cache(tenant_id, instrument=NIFTY_SYMBOL)
    engine_enabled = True
    engine_computing = False
    if isinstance(frame, dict):
        engine_enabled = bool(frame.get("engine_enabled", True))
        engine_computing = bool(frame.get("engine_computing"))

    feed = _feed_from_frame_metrics(frame if isinstance(frame, dict) else None)
    if isinstance(frame, dict):
        for key in ("ce_symbol", "pe_symbol", "nifty_ltp", "atm"):
            if frame.get(key) is not None:
                feed[key] = frame[key]
        ce_symbol = ce_symbol or str(frame.get("ce_symbol") or "")
        pe_symbol = pe_symbol or str(frame.get("pe_symbol") or "")

    feed = await _overlay_row_caches(tenant_id, feed)
    feed = await _overlay_book_feed(
        tenant_id,
        feed,
        ce_symbol=ce_symbol,
        pe_symbol=pe_symbol,
        fut_symbol=fut_symbol,
    )

    warnings: list[str] = []
    if not engine_enabled:
        warnings.append("Signal engine stopped — start Signals ops to warm feed.")
    elif feed.get("nifty_ltp") is None:
        warnings.append("Waiting for NIFTY book tick…")

    ticker: dict[str, Any] = {}
    try:
        from app.domains.kite_ticker_hub import read_ticker_health

        ticker = await read_ticker_health(tenant_id)
    except Exception:  # noqa: BLE001
        pass

    now_ms = int(time.time() * 1000)
    try:
        from app.domains.nifty_sheet_history_store import (
            get_day_sections,
            list_available_days,
            maybe_append_section_snapshot,
        )

        await maybe_append_section_snapshot(
            tenant_id,
            feed=feed,
            spot=float(feed["nifty_ltp"]) if feed.get("nifty_ltp") is not None else None,
        )
        history = await get_day_sections(tenant_id)
        history_days = await list_available_days(tenant_id)
    except Exception:  # noqa: BLE001
        history = {"ok": True, "day": "", "sections": []}
        history_days = []

    return {
        "ok": True,
        "underlying": {"symbol": NIFTY_SYMBOL, "label": NIFTY_LABEL},
        "engine_enabled": engine_enabled,
        "engine_computing": engine_computing,
        "feed": feed,
        "specs": sheet_specs_for_client(),
        "live_warnings": warnings,
        "spot": feed.get("nifty_ltp"),
        "atm_strike": feed.get("atm"),
        "ticker": ticker,
        "stream_interval_ms": SHEET_STREAM_INTERVAL_MS,
        "computed_at_ms": now_ms,
        "history": history,
        "history_days": history_days,
    }


class NiftyEntrySheetService:
    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context
        self._engine = SignalEngineService(session, context)

    async def _nifty_config(self) -> SignalEngineConfig:
        loaded = await self._engine._load_config()
        return replace(
            loaded,
            underlying_symbol=NIFTY_SYMBOL,
            underlying_label=NIFTY_LABEL,
        )

    async def seed_cold_frame(self) -> tuple[dict[str, Any], bool]:
        """Cold SSE open — register watcher; background worker fills Redis."""
        from app.domains.signal_engine import seed_stream_cold_frame

        tenant_id = _tenant_key(self.context)
        config = await self._nifty_config()
        payload, should_refresh = await seed_stream_cold_frame(
            self._engine, instrument=NIFTY_SYMBOL
        )
        frame = await build_sheet_stream_frame(
            tenant_id,
            ce_symbol=str(config.ce_symbol or ""),
            pe_symbol=str(config.pe_symbol or ""),
            fut_symbol=str(config.fut_symbol or config.nifty_fut_symbol or ""),
        )
        frame["engine_computing"] = should_refresh or payload.get("engine_computing")
        return frame, should_refresh


def _sheet_evaluate_rule(
    rule: str,
    value: float | None,
    target: float,
    *,
    feed: dict[str, Any],
    spec: dict[str, Any],
) -> bool | None:
    if rule == "iv_below_day_high":
        iv = feed.get("iv")
        high = feed.get("iv_day_high")
        if iv is None or high is None:
            return None
        return float(iv) < float(high)
    if rule == "abs_lte" and spec.get("id") == "vix_chg":
        return value is not None and abs(value) <= target
    return _evaluate_rule(
        rule,  # type: ignore[arg-type]
        value,
        target,
        feed=feed,
        ce=None,
        pe=None,
        spec=spec,
    )


def evaluate_nifty_entry_sheet(feed: dict[str, Any]) -> dict[str, Any]:
    """Server-side evaluator — used by tests; UI evaluates client-side."""
    rows: list[dict[str, Any]] = []
    evaluable = passed = gates_total = 0
    for spec in NIFTY_ENTRY_SHEET_SPECS:
        rule = str(spec.get("rule") or "info")
        target = float(spec.get("target") or 0)
        gates_entry = bool(spec.get("gates_entry", False))
        feed_key = str(spec.get("feed_key") or spec["id"])
        raw = feed.get(feed_key)
        value = float(raw) if raw is not None else None
        ok = _sheet_evaluate_rule(rule, value, target, feed=feed, spec=spec)
        if gates_entry:
            gates_total += 1
        display_passed: bool | None = ok if rule != "info" else None
        if gates_entry and ok is not None:
            evaluable += 1
            if ok:
                passed += 1
        target_label = _format_target(rule, target, spec)  # type: ignore[arg-type]
        if spec.get("id") == "vix_chg":
            target_label = f"within ±{target:g} pts"
        elif rule == "iv_below_day_high":
            target_label = "< today high"
        rows.append(
            {
                "row": spec["row"],
                "id": spec["id"],
                "label": spec["label"],
                "value": value,
                "target": target_label,
                "passed": display_passed,
                "gates_entry": gates_entry,
            }
        )
    return {
        "rows": rows,
        "entry_ready": evaluable > 0 and passed == evaluable,
        "passed": passed,
        "evaluable": evaluable,
        "gates_total": gates_total,
    }
