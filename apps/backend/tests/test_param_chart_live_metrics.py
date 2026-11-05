"""Tests for Param Chart live metrics resolution."""

from __future__ import annotations

import pytest

from app.domains import param_chart_cache as pc_cache
from app.domains import signal_engine_cache as signal_cache
from app.domains.param_chart import ParamChartConfig, _resolve_live_metrics
from app.domains.signal_matrix import row_metric_id


@pytest.fixture(autouse=True)
def _reset_caches() -> None:
    pc_cache.reset_param_chart_cache_for_tests()
    signal_cache.reset_signal_cache_for_tests()
    yield
    pc_cache.reset_param_chart_cache_for_tests()
    signal_cache.reset_signal_cache_for_tests()


@pytest.mark.asyncio
async def test_resolve_live_metrics_from_caches() -> None:
    tenant = "tenant-live"
    cfg = ParamChartConfig(
        underlying_symbol="NSE:NIFTY 50",
        strike=24000,
        fut_symbol="NFO:NIFTY26SEPFUT",
        ce_symbol="NFO:NIFTY26SEP24000CE",
        pe_symbol="NFO:NIFTY26SEP24000PE",
        live_expiry_code="26SEP",
    )
    await signal_cache.set_metric(
        tenant,
        row_metric_id("trend", cfg.underlying_symbol),
        "medium",
        {"adx": 18.4},
    )
    await signal_cache.set_metric(
        tenant,
        row_metric_id("option_chain", cfg.underlying_symbol),
        "medium",
        {"pcr": 0.92, "max_pain": 24100.0},
    )
    await signal_cache.set_metric(
        tenant,
        row_metric_id("atm_iv", cfg.underlying_symbol),
        "medium",
        14.2,
    )

    metrics = await _resolve_live_metrics(tenant, cfg, quotes={})
    assert metrics["chk_003"]["value"] == 18.4
    assert metrics["chk_008"]["value"] == 0.92
    assert metrics["max_pain_check"]["value"] == 24100.0
    assert metrics["chk_006"]["value"] == 14.2


@pytest.mark.asyncio
async def test_resolve_live_metrics_prefers_pe_leg_adx() -> None:
    tenant = "tenant-pe-adx"
    cfg = ParamChartConfig(
        underlying_symbol="NSE:NIFTY 50",
        strike=24050,
        fut_symbol="NFO:NIFTY26SEPFUT",
        ce_symbol="NFO:NIFTY26SEP24050CE",
        pe_symbol="NFO:NIFTY26SEP24050PE",
        live_expiry_code="26SEP",
    )
    await signal_cache.set_metric(
        tenant,
        row_metric_id("trend", cfg.underlying_symbol),
        "medium",
        {"adx": 18.0},
    )
    await signal_cache.set_metric(
        tenant,
        "param_chart:pe_trend:NFO:NIFTY26SEP24050PE",
        "medium",
        {"adx": 36.72, "symbol": "NFO:NIFTY26SEP24050PE"},
    )

    metrics = await _resolve_live_metrics(tenant, cfg, quotes={})
    assert metrics["chk_003"]["value"] == 36.72
    assert metrics["chk_003"]["hint"] == "24050 PE 1m"


@pytest.mark.asyncio
async def test_resolve_live_metrics_pins_adx_when_trend_cache_expires() -> None:
    tenant = "tenant-pin"
    cfg = ParamChartConfig(
        underlying_symbol="NSE:NIFTY 50",
        strike=24000,
        fut_symbol="NFO:NIFTY26SEPFUT",
        ce_symbol="NFO:NIFTY26SEP24000CE",
        pe_symbol="NFO:NIFTY26SEP24000PE",
        live_expiry_code="26SEP",
    )
    await signal_cache.set_session_value(
        tenant,
        "param_chart:live_strip:NSE:NIFTY 50",
        {"adx": 22.1, "iv": 13.8},
    )

    metrics = await _resolve_live_metrics(tenant, cfg, quotes={})
    assert metrics["chk_003"]["value"] == 22.1
    assert metrics["chk_006"]["value"] == 13.8
