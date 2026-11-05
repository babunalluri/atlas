"""Tests for the NIFTY 50 entry sheet evaluator."""

from __future__ import annotations

from app.domains.nifty_entry_sheet import evaluate_nifty_entry_sheet


def test_nifty_sheet_all_pass() -> None:
    feed = {
        "adx": 20.0,
        "index_nifty_chg": 0.2,
        "index_banknifty_chg": -0.3,
        "index_sensex_chg": 0.1,
        "vix_chg": 1.5,
        "pcr": 1.15,
        "ivp": 55.0,
        "ce": 120.5,
        "pe": 118.0,
        "iv": 14.0,
        "iv_day_high": 15.0,
        "oi_pct_chg": 62.0,
    }
    out = evaluate_nifty_entry_sheet(feed)
    assert out["entry_ready"] is True
    assert out["passed"] == 9
    assert len(out["rows"]) == 11
    ce_row = next(r for r in out["rows"] if r["id"] == "ce")
    assert ce_row["passed"] is None
    assert ce_row["value"] == 120.5


def test_nifty_sheet_fails_on_adx_and_oi() -> None:
    feed = {
        "adx": 30.0,
        "index_nifty_chg": 0.2,
        "index_banknifty_chg": 0.2,
        "index_sensex_chg": 0.2,
        "vix_chg": 1.0,
        "pcr": 1.1,
        "ivp": 50.0,
        "ce": 100.0,
        "pe": 99.0,
        "iv": 12.0,
        "iv_day_high": 13.0,
        "oi_pct_chg": 10.0,
    }
    out = evaluate_nifty_entry_sheet(feed)
    assert out["entry_ready"] is False
    adx = next(r for r in out["rows"] if r["id"] == "adx")
    oi = next(r for r in out["rows"] if r["id"] == "oi_pct_chg")
    assert adx["passed"] is False
    assert oi["passed"] is False


def test_nifty_sheet_vix_abs_limit() -> None:
    feed = {
        "adx": 10.0,
        "index_nifty_chg": 0.0,
        "index_banknifty_chg": 0.0,
        "index_sensex_chg": 0.0,
        "vix_chg": 3.5,
        "pcr": 1.1,
        "ivp": 40.0,
        "iv": 10.0,
        "iv_day_high": 12.0,
        "oi_pct_chg": 60.0,
    }
    out = evaluate_nifty_entry_sheet(feed)
    vix = next(r for r in out["rows"] if r["id"] == "vix_chg")
    assert vix["passed"] is False
    assert vix["target"] == "within ±2.99 pts"
