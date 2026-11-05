"""Helpers for desk SSE streams (Signal / Options Lab / Param Chart)."""

from __future__ import annotations

from typing import Any, Mapping

# SSE comment — keeps proxies/browsers from idle-closing; clients ignore it.
SSE_KEEPALIVE = b":\n\n"


def stream_revision(payload: Mapping[str, Any]) -> tuple[Any, ...]:
    """Stable identity of a desk frame for duplicate suppression.

    Deliberately ignores ``data_age_ms`` (changes every poll) so identical
    worker snapshots do not force React re-renders at STREAM_INTERVAL_MS.
    ``snapshot_stale`` is included so the UI still sees the Running→Stale flip.
    ``globals_computed_at_ms`` + instrument ensure matrix row refreshes (and
    globals-only refreshes) are not incorrectly deduped against each other.
    """
    underlying = payload.get("underlying") if isinstance(payload.get("underlying"), dict) else {}
    kite_live = payload.get("kite_live") if isinstance(payload.get("kite_live"), dict) else {}
    return (
        payload.get("computed_at_ms"),
        payload.get("globals_computed_at_ms"),
        payload.get("instrument") or underlying.get("symbol"),
        payload.get("fetched_at"),
        payload.get("engine_computing"),
        payload.get("engine_enabled"),
        payload.get("feed_source"),
        payload.get("snapshot_stale"),
        payload.get("quote_source"),
        payload.get("underlying_symbol"),
        payload.get("fut_symbol"),
        payload.get("wings"),
        payload.get("ok"),
        payload.get("passed"),
        payload.get("evaluable"),
        payload.get("error"),
        # Param Chart overlay: LTP can move many times inside one fetched_at second.
        kite_live.get("spot"),
        kite_live.get("ce"),
        kite_live.get("pe"),
        payload.get("quote_stale"),
    )


def param_chart_stream_revision(payload: Mapping[str, Any]) -> tuple[Any, ...]:
    """Param Chart overlay identity — includes live metrics + today bar fields.

    ``stream_revision`` alone misses ADX/RSI and premium trail moves when spot
    is unchanged inside the same ``fetched_at`` second.
    """
    live = (
        payload.get("live_metrics")
        if isinstance(payload.get("live_metrics"), dict)
        else {}
    )
    metrics_bits = tuple(
        sorted(
            (
                mid,
                row.get("value") if isinstance(row, dict) else row,
                row.get("passed") if isinstance(row, dict) else None,
            )
            for mid, row in live.items()
        )
    )
    days = payload.get("days") if isinstance(payload.get("days"), list) else []
    day_bits = tuple(
        (
            d.get("close"),
            d.get("open"),
            d.get("high"),
            d.get("low"),
            d.get("total"),
            d.get("pct_vs_entry"),
        )
        for d in days
        if isinstance(d, dict)
    )
    today_s = str(payload.get("today") or "")
    today_bar_count = sum(
        1
        for d in days
        if isinstance(d, dict) and str(d.get("date") or "").startswith(today_s)
    ) if today_s else len(days)
    return stream_revision(payload) + (metrics_bits, day_bits, today_bar_count)
