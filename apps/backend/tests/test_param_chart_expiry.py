"""Tests for Param Chart live expiry helpers."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

from app.domains.param_chart_expiry import (
    expiry_code_from_fut,
    fallback_monthly_expiries,
    option_symbols_for_expiry,
    pick_default_live_expiry,
)


def test_expiry_code_from_fut() -> None:
    assert expiry_code_from_fut("NFO:NIFTY26SEPFUT") == "26SEP"
    assert expiry_code_from_fut("") is None


def test_option_symbols_for_expiry() -> None:
    ce, pe = option_symbols_for_expiry("NSE:NIFTY 50", 24000, "26SEP")
    assert ce == "NFO:NIFTY26SEP24000CE"
    assert pe == "NFO:NIFTY26SEP24000PE"


def test_fallback_monthly_expiries() -> None:
    when = datetime(2026, 8, 31, 12, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
    rows = fallback_monthly_expiries("NSE:NIFTY 50", now=when, count=2)
    assert len(rows) >= 1
    assert rows[0]["code"]
    assert pick_default_live_expiry(rows) == rows[0]["code"]
