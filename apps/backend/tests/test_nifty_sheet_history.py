"""Tests for NIFTY sheet section history store."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app.domains import nifty_sheet_history_store as store

IST = ZoneInfo("Asia/Kolkata")


@pytest.mark.asyncio
async def test_append_and_load_section(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("DOCUMENT_BUCKET", "")
    monkeypatch.setattr(store, "_local_root", lambda: tmp_path)
    store.reset_nifty_sheet_history_for_tests()
    store._write_gate.clear()

    when = datetime(2026, 8, 31, 9, 20, tzinfo=IST)
    feed = {
        "adx": 22.5,
        "index_nifty_chg": 0.12,
        "index_banknifty_chg": -0.08,
        "index_sensex_chg": 0.05,
        "vix_chg": 1.2,
        "pcr": 1.15,
        "ivp": 45.0,
        "ce": 120.0,
        "pe": 118.0,
        "iv": 14.0,
        "iv_day_high": 15.0,
        "oi_pct_chg": 55.0,
    }
    row = await store.append_section_snapshot("t1", feed=feed, spot=24050.0, when=when)
    assert row is not None
    assert row["section_id"] == "09:20:00"

    doc = await store.get_day_sections("t1", day="2026-08-31")
    assert len(doc["sections"]) == 1
    assert doc["sections"][0]["values"]["adx"] == 22.5

    # Upsert same second
    feed2 = {**feed, "adx": 23.0}
    await store.append_section_snapshot("t1", feed=feed2, when=when)
    doc2 = await store.get_day_sections("t1", day="2026-08-31")
    assert len(doc2["sections"]) == 1
    assert doc2["sections"][0]["values"]["adx"] == 23.0

    when2 = datetime(2026, 8, 31, 9, 20, 1, tzinfo=IST)
    await store.append_section_snapshot("t1", feed=feed2, when=when2)
    doc3 = await store.get_day_sections("t1", day="2026-08-31")
    assert len(doc3["sections"]) == 2
    assert doc3["sections"][1]["section_id"] == "09:20:01"

    path = tmp_path / "t1" / "2026-08-31.json"
    assert path.is_file()
