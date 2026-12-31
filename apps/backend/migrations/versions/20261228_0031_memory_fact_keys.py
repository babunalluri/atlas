"""Memory facts match without their final period ("Doors lock at 8 pm" is "Doors lock
at 8 pm."), as impressions already do: recompute every stored key, and the embedding
hash that recorded the old one, so prepared facts stay prepared.

Revision ID: 20261228_0031
Revises: 20261224_0030
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable

import sqlalchemy as sa
from alembic import op

revision = "20261228_0031"
down_revision = "20261224_0030"
branch_labels = None
depends_on = None


def _spaced(text: str) -> str:
    return " ".join(text.split()).lower()


def _key_with_period(text: str) -> str:
    return hashlib.sha256(_spaced(text).encode()).hexdigest()


def _key(text: str) -> str:
    return hashlib.sha256(_spaced(text).rstrip(".").rstrip().encode()).hexdigest()


def _rekey(old: Callable[[str], str], new: Callable[[str], str]) -> None:
    bind = op.get_bind()
    rows = bind.execute(sa.text("SELECT id, fact, fact_key, embedded_hash FROM memory_facts")).all()
    for row in rows:
        key = new(row.fact)
        if key == row.fact_key:
            continue
        embedded = key if row.embedded_hash in (row.fact_key, old(row.fact)) else row.embedded_hash
        bind.execute(
            sa.text(
                "UPDATE memory_facts SET fact_key = :key, embedded_hash = :embedded WHERE id = :id"
            ),
            {"key": key, "embedded": embedded, "id": row.id},
        )


def upgrade() -> None:
    _rekey(_key_with_period, _key)


def downgrade() -> None:
    _rekey(_key, _key_with_period)
