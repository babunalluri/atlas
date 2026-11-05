"""Param Chart — live option expiry discovery + CE/PE symbol build."""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from app.domains.options_lab import FUT_ROOT_BY_UNDERLYING, MONTH_CODES, suggest_fut_symbol
from app.domains.options_lab_portfolios import parse_option_symbol

IST = ZoneInfo("Asia/Kolkata")
_FUT_MONTHLY_RE = re.compile(r"(\d{2})([A-Z]{3})FUT$")


def _option_meta(underlying_symbol: str) -> tuple[str, str] | None:
    sym = underlying_symbol.strip()
    return FUT_ROOT_BY_UNDERLYING.get(sym)


def expiry_code_from_fut(fut_symbol: str | None) -> str | None:
    """``NFO:NIFTY26SEPFUT`` → ``26SEP``."""
    raw = str(fut_symbol or "").strip().upper()
    if not raw:
        return None
    body = raw.split(":", 1)[-1]
    match = _FUT_MONTHLY_RE.search(body)
    if not match:
        return None
    return f"{match.group(1)}{match.group(2)}"


def fut_symbol_for_expiry_code(underlying_symbol: str, expiry_code: str) -> str | None:
    meta = _option_meta(underlying_symbol)
    if not meta:
        return None
    exchange, root = meta
    code = expiry_code.strip().upper()
    if re.fullmatch(r"\d{2}[A-Z]{3}", code):
        return f"{exchange}:{root}{code}FUT"
    return None


def option_symbols_for_expiry(
    underlying_symbol: str,
    strike: int,
    expiry_code: str,
) -> tuple[str, str]:
    meta = _option_meta(underlying_symbol)
    if meta:
        exchange, root = meta
    else:
        exchange = "NFO"
        root = underlying_symbol.split(":")[-1].replace(" ", "").upper()
    code = expiry_code.strip().upper()
    return (
        f"{exchange}:{root}{code}{int(strike)}CE",
        f"{exchange}:{root}{code}{int(strike)}PE",
    )


def _parse_expiry_date(row: dict[str, Any], expiry_code: str) -> date | None:
    raw = str(row.get("expiry") or "")[:10]
    if raw:
        try:
            return date.fromisoformat(raw)
        except ValueError:
            pass
    # Monthly code → last Thursday heuristic
    match = re.fullmatch(r"(\d{2})([A-Z]{3})", expiry_code.upper())
    if match:
        yy = int(match.group(1))
        mon = MONTH_CODES.index(match.group(2)) + 1
        year = 2000 + yy
        last = date(year, mon, 1)
        import calendar as cal

        last_day = cal.monthrange(year, mon)[1]
        d = date(year, mon, last_day)
        while d.weekday() != 3:
            d -= timedelta(days=1)
        return d
    return None


def _expiry_label(expiry_date: date, *, today: date) -> str:
    delta = (expiry_date - today).days
    if delta == 0:
        return "Today"
    if delta == 1:
        return "Tomorrow"
    if delta < 7:
        return f"{delta} days"
    if delta < 14:
        return "2 weeks"
    if delta < 22:
        return "3 weeks"
    return expiry_date.strftime("%d %b")


def list_expiries_from_rows(
    underlying_symbol: str,
    rows: list[dict[str, Any]] | None,
    *,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Unique tradable expiries for an index/equity root from Kite instrument rows."""
    meta = _option_meta(underlying_symbol)
    if not meta:
        return []
    exchange, root = meta
    now = now or datetime.now(IST)
    today = now.date()
    seen: dict[str, dict[str, Any]] = {}

    for row in rows or []:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("tradingsymbol") or "").upper()
        if not sym.startswith(root):
            continue
        itype = str(row.get("instrument_type") or "").upper()
        code: str | None = None
        if itype == "FUT" and sym.endswith("FUT"):
            code = sym[len(root) : -3]
        elif itype in {"CE", "PE"}:
            parsed = parse_option_symbol(f"{exchange}:{sym}")
            if parsed:
                code = str(parsed["expiry"])
        if not code:
            continue
        exp_date = _parse_expiry_date(row, code)
        if exp_date is None or exp_date < today:
            continue
        prev = seen.get(code)
        if prev and str(prev.get("expiry_date") or "") <= str(exp_date):
            continue
        fut = fut_symbol_for_expiry_code(underlying_symbol, code)
        if not fut and itype == "FUT":
            fut = f"{exchange}:{sym}"
        seen[code] = {
            "code": code,
            "expiry_date": exp_date.isoformat(),
            "label": _expiry_label(exp_date, today=today),
            "fut_symbol": fut or "",
            "weekly": not re.fullmatch(r"\d{2}[A-Z]{3}", code),
        }

    out = sorted(seen.values(), key=lambda item: str(item.get("expiry_date") or ""))
    return out[:16]


def fallback_monthly_expiries(
    underlying_symbol: str,
    *,
    now: datetime | None = None,
    count: int = 4,
) -> list[dict[str, Any]]:
    """When instruments are unavailable — next monthly FUT expiries only."""
    now = now or datetime.now(IST)
    today = now.date()
    out: list[dict[str, Any]] = []
    cursor = now
    for _ in range(count):
        fut = suggest_fut_symbol(underlying_symbol, when=cursor)
        code = expiry_code_from_fut(fut)
        if not code:
            break
        exp_date = _parse_expiry_date({}, code)
        if exp_date is None or exp_date < today:
            cursor = cursor + timedelta(days=28)
            continue
        if code not in {item["code"] for item in out}:
            out.append(
                {
                    "code": code,
                    "expiry_date": exp_date.isoformat(),
                    "label": _expiry_label(exp_date, today=today),
                    "fut_symbol": fut,
                    "weekly": False,
                }
            )
        cursor = cursor + timedelta(days=28)
    return out


def pick_default_live_expiry(expiries: list[dict[str, Any]]) -> str | None:
    if not expiries:
        return None
    # Prefer nearest weekly, else first (nearest date).
    weekly = [e for e in expiries if e.get("weekly")]
    if weekly:
        return str(weekly[0]["code"])
    return str(expiries[0]["code"])
