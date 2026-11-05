"""Shared signal-engine timing constants (single source of truth)."""

from __future__ import annotations

from typing import Literal

Tier = Literal["slow", "medium", "fast", "broker"]

# UI stream cadence (~8 Hz). Broker fetches are throttled separately.
STREAM_INTERVAL_MS = 125
# Book-first Tier A ticks (ticker hub alive) — ~5 Hz worker floor.
# SSE may poll faster at STREAM_INTERVAL_MS; duplicate frames are suppressed
# via stream_revision() so 8 Hz does not force identical React updates.
# Cold REST/IV remains slower.
SIGNAL_ACTIVE_TICK_MS = 200
BROKER_QUOTE_TTL_MS = 500
# When the live ticker book is empty/dead, REST gap-fill is capped to this
# cadence so a 200ms worker loop cannot stampede the sandbox.
TIER_A_REST_GAP_FILL_MS = 5_000

TIER_TTL_MS: dict[Tier, int] = {
    "slow": 3_600_000,
    "medium": 60_000,
    "fast": STREAM_INTERVAL_MS,
    "broker": BROKER_QUOTE_TTL_MS,
}

# Per-metric overrides (Phase 3 first-party Kite makes these affordable).
# Keep generic ``medium`` at 60s for Dow/aux that still share that tier name.
OPTION_CHAIN_TTL_MS = 15_000
TREND_TTL_MS = 90_000
LEVELS_TTL_MS = 30_000
ATM_IV_TTL_MS = 45_000
# Tier-B proactive refresh — refill before Redis TTL drops (see _tier_b_should_refresh).
TIER_B_CACHE_REFRESH_RATIO = 0.75
# Background Tier-B gate — must be ≤ chain TTL so PCR/IV refresh on cadence.
TIER_B_REFRESH_GATE_MS = 12_000
# NSE public HTTP can take minutes (homepage + several paths). Cap the asyncio
# wait so Tier B cannot pin a pooled DB connection; in-flight TTL must outlast
# this wait so the 12s gate cannot stampede a second fetch.
NSE_SLOW_FETCH_TIMEOUT_S = 20.0
NSE_SLOW_INFLIGHT_TTL_MS = 25_000
# Matrix row bg refresh gate — stops tick-cadence create_task pileups that
# exhaust the DB pool when row compute (>tick) overlaps. Aligns with chain TTL.
MATRIX_REFRESH_GATE_MS = 15_000
# How many non-primary matrix rows one pass may compute. The watch set is
# already bounded by WATCH_TTL_SECONDS (only instruments with a live SSE
# reader are in it), so this caps a burst of opened windows, not the
# instrument menu.
MATRIX_MAX_EXTRA_ROWS = 12
# Wall-clock budget for one matrix pass. Rows compute sequentially (each is a
# full state build), so a flat count alone let a large watch set run far past
# the refresh gate and starve the tail. Stop starting new rows once the budget
# is spent; the next pass resumes where this one left off, so every watched row
# still gets served — just in rotation rather than all in one pass.
MATRIX_PASS_BUDGET_MS = 10_000

# Ticker sleeps longer when no admin desk has an open SSE connection.
TICKER_IDLE_POLL_SECONDS = 2.0

# Must exceed a slow state_for_stream / sandbox tick so the watch key cannot
# expire mid-compute (touch used to run only AFTER the frame was built).
WATCH_TTL_SECONDS = 45
# Redis keeps last-good longer than the badge "fresh" window so SSE can serve
# stale frames (snapshot_stale=true) instead of missing and cold-recomputing.
# 45s: sandbox-backed ticks on small VMs often take 15–40s; while a refresh is
# in flight we also force fresh (see compute_lock_held).
SNAPSHOT_FRESH_MS = 45_000
# 10 min last-good: brief SSE gaps / tab blips must not wipe the board.
SNAPSHOT_TTL_MS = 600_000
# Short lock TTL so a killed worker self-heals quickly; holders must heartbeat.
LOCK_TTL_MS = 10_000
LOCK_HEARTBEAT_SECONDS = 3.0

# How long SSE waits for an in-flight compute before starting its own.
STREAM_COMPUTE_WAIT_MS = 3_000
# Hard cap for a single state() under sandbox pressure (small VMs).
STATE_COMPUTE_TIMEOUT_MS = 45_000
# Loop-level guard: one slow tick() must not block the worker forever.
# Slightly above STATE_COMPUTE_TIMEOUT so a single-tenant refresh can finish.
SIGNAL_TICK_DEADLINE_SECONDS = (STATE_COMPUTE_TIMEOUT_MS / 1000.0) + 15.0
# Provisional frame TTL while the first live tick is still warming.
ENGINE_STARTING_SNAPSHOT_MS = 90_000
# BUY must see at least this fraction of gates_entry rows with data (or fail-closed
# votes). Prevents a budget-truncated tick from manufacturing entry_ready on a
# tiny all-pass subset (e.g. 22/22 while 30 Yahoo/Tier-B gates abstained).
ENTRY_GATE_COVERAGE_RATIO = 0.85
