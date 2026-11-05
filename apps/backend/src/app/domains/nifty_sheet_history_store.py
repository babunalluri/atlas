"""Durable NIFTY sheet section history — one JSON file per tenant per trading day.

Each **section** is a 1-second IST bucket (``09:20:05``) storing all 11 param values
at the last tick in that second. Files live under ``document_upload_dir`` or S3.
"""

from __future__ import annotations

import json
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from anyio import to_thread

from app.core.logging import get_logger
from app.core.settings import get_settings
from app.domains.nifty_entry_sheet import NIFTY_ENTRY_SHEET_SPECS

logger = get_logger(__name__)

IST = ZoneInfo("Asia/Kolkata")
PREFIX = "nifty-sheet/history"
READ_CACHE_TTL_S = 5.0
MAX_SECTIONS_PER_DAY = 28_800  # ~8h at 1 Hz

_s3_cached: tuple[tuple[Any, ...], Any, str] | None = None
_read_cache: dict[str, tuple[float, dict[str, Any] | None]] = {}


def reset_nifty_sheet_history_for_tests() -> None:
    _read_cache.clear()


def _ist_now() -> datetime:
    return datetime.now(IST)


def _day_iso(when: datetime | None = None) -> str:
    return (when or _ist_now()).date().isoformat()


def section_id_for(when: datetime | None = None) -> str:
    """One row per second within a day, e.g. ``09:20:05``."""
    return (when or _ist_now()).strftime("%H:%M:%S")


def section_heading_for(when: datetime | None = None) -> str:
    return f"{section_id_for(when)} IST"


def _tenant_dir_name(tenant_id: str) -> str:
    return "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in str(tenant_id))[:64]


def _day_key(tenant_id: str, day: str) -> str:
    safe = _tenant_dir_name(tenant_id)
    return f"{PREFIX}/{safe}/{day}.json"


def _cache_key(tenant_id: str, day: str) -> str:
    return f"{tenant_id}|{day}"


def _local_root() -> Path:
    return Path(get_settings().document_upload_dir) / "nifty-sheet-history"


def _s3_client_and_bucket() -> tuple[Any, str] | None:
    global _s3_cached
    cfg = get_settings()
    bucket = (cfg.document_bucket or "").strip()
    if not bucket:
        return None
    secret = None
    if cfg.aws_secret_access_key is not None:
        secret = cfg.aws_secret_access_key.get_secret_value()
    cache_key = (
        bucket,
        cfg.aws_region,
        cfg.aws_endpoint_url,
        cfg.aws_access_key_id,
        secret,
    )
    if _s3_cached is not None and _s3_cached[0] == cache_key:
        return _s3_cached[1], _s3_cached[2]
    try:
        import boto3
        from botocore.client import Config as BotoConfig
    except Exception:  # noqa: BLE001
        return None
    client = boto3.client(
        "s3",
        region_name=cfg.aws_region,
        endpoint_url=cfg.aws_endpoint_url or None,
        aws_access_key_id=cfg.aws_access_key_id or None,
        aws_secret_access_key=secret,
        config=BotoConfig(signature_version="s3v4"),
    )
    _s3_cached = (cache_key, client, bucket)
    return client, bucket


def _parse_payload(raw: bytes) -> dict[str, Any] | None:
    try:
        data = json.loads(raw.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _feed_to_values(feed: dict[str, Any]) -> dict[str, float | None]:
    out: dict[str, float | None] = {}
    for spec in NIFTY_ENTRY_SHEET_SPECS:
        fkey = str(spec.get("feed_key") or spec["id"])
        raw = feed.get(fkey)
        if raw is None:
            out[fkey] = None
            continue
        try:
            out[fkey] = float(raw)
        except (TypeError, ValueError):
            out[fkey] = None
    return out


async def _load_day_doc(tenant_id: str, day: str) -> dict[str, Any]:
    ck = _cache_key(tenant_id, day)
    hit = _read_cache.get(ck)
    if hit is not None:
        expires, cached = hit
        if expires > time.monotonic() and cached is not None:
            return dict(cached)

    key = _day_key(tenant_id, day)
    doc: dict[str, Any] | None = None

    client_bucket = _s3_client_and_bucket()
    if client_bucket is not None:
        client, bucket = client_bucket

        def _get() -> bytes | None:
            try:
                resp = client.get_object(Bucket=bucket, Key=key)
                return resp["Body"].read()
            except client.exceptions.NoSuchKey:
                return None
            except Exception:  # noqa: BLE001
                return None

        raw = await to_thread.run_sync(_get)
        if raw:
            doc = _parse_payload(raw)

    if doc is None:
        path = _local_root() / _tenant_dir_name(tenant_id) / f"{day}.json"

        def _read() -> bytes | None:
            if not path.is_file():
                return None
            return path.read_bytes()

        try:
            raw = await to_thread.run_sync(_read)
        except Exception as exc:  # noqa: BLE001
            logger.warning("nifty_sheet_history_read_failed", error=str(exc)[:200])
            raw = None
        if raw:
            doc = _parse_payload(raw)

    if doc is None:
        doc = {
            "ok": True,
            "tenant_id": str(tenant_id),
            "day": day,
            "sections": [],
            "updated_at": int(time.time()),
        }

    _read_cache[ck] = (time.monotonic() + READ_CACHE_TTL_S, dict(doc))
    return doc


async def _save_day_doc(tenant_id: str, doc: dict[str, Any]) -> None:
    day = str(doc.get("day") or _day_iso())
    doc["updated_at"] = int(time.time())
    body = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    key = _day_key(tenant_id, day)

    client_bucket = _s3_client_and_bucket()
    if client_bucket is not None:
        client, bucket = client_bucket

        def _put() -> None:
            client.put_object(
                Bucket=bucket,
                Key=key,
                Body=body,
                ContentType="application/json",
            )

        try:
            await to_thread.run_sync(_put)
        except Exception as exc:  # noqa: BLE001
            logger.warning("nifty_sheet_history_s3_put_failed", error=str(exc)[:200])

    path = _local_root() / _tenant_dir_name(tenant_id) / f"{day}.json"

    def _write() -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)

    try:
        await to_thread.run_sync(_write)
    except Exception as exc:  # noqa: BLE001
        logger.warning("nifty_sheet_history_local_put_failed", error=str(exc)[:200])

    _read_cache[_cache_key(tenant_id, day)] = (
        time.monotonic() + READ_CACHE_TTL_S,
        dict(doc),
    )


_write_gate: dict[str, float] = {}
HISTORY_WRITE_INTERVAL_S = 1.0


async def maybe_append_section_snapshot(
    tenant_id: str,
    *,
    feed: dict[str, Any],
    spot: float | None = None,
    when: datetime | None = None,
) -> dict[str, Any] | None:
    """Append/upsert the current second at most once per second (SSE ~500ms)."""
    now_mono = time.monotonic()
    last = _write_gate.get(str(tenant_id), 0.0)
    if now_mono - last < HISTORY_WRITE_INTERVAL_S:
        return None
    _write_gate[str(tenant_id)] = now_mono
    return await append_section_snapshot(
        tenant_id, feed=feed, spot=spot, when=when
    )


async def append_section_snapshot(
    tenant_id: str,
    *,
    feed: dict[str, Any],
    spot: float | None = None,
    when: datetime | None = None,
) -> dict[str, Any] | None:
    """Upsert the current second with latest feed values."""
    now = when or _ist_now()
    day = _day_iso(now)
    sid = section_id_for(now)
    values = _feed_to_values(feed)
    if not any(v is not None for v in values.values()):
        return None

    doc = await _load_day_doc(tenant_id, day)
    sections: list[dict[str, Any]] = list(doc.get("sections") or [])
    row = {
        "section_id": sid,
        "heading": section_heading_for(now),
        "ts_ms": int(now.timestamp() * 1000),
        "spot": spot,
        "values": values,
    }
    replaced = False
    for i, existing in enumerate(sections):
        if str(existing.get("section_id")) == sid:
            sections[i] = row
            replaced = True
            break
    if not replaced:
        sections.append(row)
    sections.sort(key=lambda s: str(s.get("section_id") or ""))
    if len(sections) > MAX_SECTIONS_PER_DAY:
        sections = sections[-MAX_SECTIONS_PER_DAY:]
    doc["sections"] = sections
    await _save_day_doc(tenant_id, doc)
    return row


async def get_day_sections(
    tenant_id: str, *, day: str | None = None
) -> dict[str, Any]:
    """Return today's (or given day's) section list for the history grid."""
    day_key = day or _day_iso()
    doc = await _load_day_doc(tenant_id, day_key)
    return {
        "ok": True,
        "day": day_key,
        "sections": list(doc.get("sections") or []),
        "updated_at": doc.get("updated_at"),
    }


async def list_available_days(tenant_id: str, *, limit: int = 14) -> list[str]:
    """Recent day keys newest-first (local disk; S3 listing optional later)."""
    root = _local_root() / _tenant_dir_name(tenant_id)
    days: list[str] = []

    def _scan() -> list[str]:
        if not root.is_dir():
            return []
        out: list[str] = []
        for path in root.glob("*.json"):
            stem = path.stem
            if len(stem) == 10 and stem[4] == "-" and stem[7] == "-":
                out.append(stem)
        return sorted(out, reverse=True)

    try:
        days = await to_thread.run_sync(_scan)
    except Exception:  # noqa: BLE001
        days = []
    today = _day_iso()
    if today not in days:
        days = [today, *days]
    return days[:limit]
