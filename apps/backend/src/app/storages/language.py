"""The Storages query language: a small, SurrealQL-like language parsed here.

A query is parsed into statements (below) and run by ``app.storages.engine``,
which turns each one into parameterised SQL over the storage's own records.
Query text is never sent to the database, so a query can only ever reach the
storage it was run on. ``$name`` parameters are substituted as values while
parsing, never as text.

Supported (keywords in any case, statements separated by ``;``)::

    SELECT * | field [AS alias], ... | count() [AS alias] | VALUE field
        FROM table [WHERE cond] [ORDER [BY] field [ASC|DESC], ...]
        [LIMIT n] [START [AT] n] [GROUP ALL]
    CREATE table[:key] [CONTENT {...} | SET field = value, ...]
    INSERT INTO table {...} | [{...}, ...]
    UPSERT table:key [CONTENT {...} | MERGE {...} | SET ...]
    UPDATE table[:key] (SET field = value | field += value | field -= value, ...
                        | MERGE {...} | CONTENT {...}) [WHERE cond]
    DELETE [FROM] table[:key] [WHERE cond]
    DEFINE TABLE [IF NOT EXISTS] table [SCHEMALESS | SCHEMAFULL]
    DEFINE FIELD field ON [TABLE] table [TYPE type] [DEFAULT value]
    DEFINE INDEX name ON [TABLE] table FIELDS field, ... [UNIQUE]
    REMOVE TABLE table | REMOVE FIELD field ON [TABLE] table | REMOVE INDEX name ON [TABLE] table
    INFO FOR DB | INFO FOR TABLE table

Conditions compare a field with a value: ``= == != < <= > >= ~ !~ CONTAINS
CONTAINSNOT CONTAINSALL CONTAINSANY IN INSIDE NOT IN NOTINSIDE IS [NOT]``,
joined with ``AND``/``&&``, ``OR``/``||``, ``NOT``/``!`` and parentheses.
Values are JSON-like (strings in single or double quotes, numbers, true,
false, null/NONE, arrays, objects with bare or quoted keys), ``$params``,
``time::now()`` and ``rand::uuid()``.
"""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

MAX_QUERY_CHARS = 50_000
MAX_STATEMENTS = 50
MAX_DEPTH = 32
MAX_PATH_PARTS = 8

NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,62}")
KEY = re.compile(r"[A-Za-z0-9_-]{1,128}")
TYPES = {"any", "string", "number", "int", "float", "bool", "datetime", "object", "array"}


class QueryError(ValueError):
    """A query that can't be parsed or run; the message is safe to show."""


# ---- statements ------------------------------------------------------------------------------


Path = tuple[str, ...]


@dataclass(frozen=True)
class Cmp:
    path: Path
    op: str  # eq ne lt le gt ge fuzzy nfuzzy contains ncontains all any in nin none some
    value: Any = None


@dataclass(frozen=True)
class And:
    items: tuple[Any, ...]


@dataclass(frozen=True)
class Or:
    items: tuple[Any, ...]


@dataclass(frozen=True)
class Not:
    item: Any


Cond = Cmp | And | Or | Not


@dataclass(frozen=True)
class Assign:
    path: Path
    op: str  # = += -=
    value: Any


@dataclass
class Select:
    table: str
    key: str | None = None  # SELECT ... FROM table:key
    fields: list[tuple[Path, str]] | None = None  # None: every field
    count: str | None = None  # count() alias
    value: Path | None = None  # SELECT VALUE field
    where: Cond | None = None
    order: list[tuple[Path, bool]] = field(default_factory=list)  # (path, descending)
    limit: int | None = None
    start: int = 0


@dataclass
class Create:
    table: str
    key: str | None
    content: dict[str, Any] | None = None
    sets: list[Assign] = field(default_factory=list)


@dataclass
class Insert:
    table: str
    records: list[dict[str, Any]]


@dataclass
class Update:
    table: str
    key: str | None
    mode: str  # set | merge | content
    sets: list[Assign] = field(default_factory=list)
    content: dict[str, Any] | None = None
    where: Cond | None = None
    upsert: bool = False


@dataclass
class Delete:
    table: str
    key: str | None
    where: Cond | None = None


@dataclass
class DefineTable:
    table: str
    mode: str | None
    if_not_exists: bool = False


@dataclass
class DefineField:
    table: str
    path: Path
    type: str
    default: Any = None
    has_default: bool = False


@dataclass
class DefineIndex:
    table: str
    name: str
    fields: list[Path]
    unique: bool


@dataclass
class Remove:
    what: str  # table | field | index
    table: str
    name: str = ""


@dataclass
class Info:
    table: str | None


Statement = (
    Select
    | Create
    | Insert
    | Update
    | Delete
    | DefineTable
    | DefineField
    | DefineIndex
    | Remove
    | Info
)
WRITES = (Create, Insert, Update, Delete)
DDL = (DefineTable, DefineField, DefineIndex, Remove)


def kind(statement: Statement) -> str:
    if isinstance(statement, Update) and statement.upsert:
        return "upsert"
    return (
        type(statement)
        .__name__.lower()
        .replace("definetable", "define table")
        .replace("definefield", "define field")
        .replace("defineindex", "define index")
    )


# ---- tokens ----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Token:
    kind: str  # name string number param sym end
    text: str
    value: Any = None
    pos: int = 0


SYMBOLS = ("==", "!=", "<=", ">=", "+=", "-=", "&&", "||", "!~", "::")
SINGLE = "=<>~!*,;:.()[]{}-+"
ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "0": "\0"}
NUMBER = re.compile(r"\d+(\.\d+)?([eE][+-]?\d+)?")


def tokenize(text: str) -> list[Token]:
    if len(text) > MAX_QUERY_CHARS:
        raise QueryError(f"The query is too long ({MAX_QUERY_CHARS:,} characters at most).")
    tokens: list[Token] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch.isspace():
            i += 1
        elif text.startswith("--", i) or text.startswith("//", i) or ch == "#":
            end = text.find("\n", i)
            i = n if end < 0 else end + 1
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end < 0:
                raise QueryError("A /* comment is never closed.")
            i = end + 2
        elif ch in "'\"":
            value, i = _string(text, i)
            tokens.append(Token("string", value, value, i))
        elif ch.isdigit():
            match = NUMBER.match(text, i)
            assert match is not None
            raw = match.group(0)
            number: float | int = float(raw) if any(c in raw for c in ".eE") else int(raw)
            tokens.append(Token("number", raw, number, i))
            i = match.end()
        elif ch == "$":
            match = NAME.match(text, i + 1)
            if match is None:
                raise QueryError(f"A parameter name must follow $ (at {i + 1}).")
            tokens.append(Token("param", match.group(0), match.group(0), i))
            i = match.end()
        elif ch.isalpha() or ch == "_":
            match = re.compile(r"[A-Za-z_][A-Za-z0-9_]*").match(text, i)
            assert match is not None
            tokens.append(Token("name", match.group(0), match.group(0), i))
            i = match.end()
        elif ch == "`":
            end = text.find("`", i + 1)
            if end < 0:
                raise QueryError("A `quoted name` is never closed.")
            tokens.append(Token("name", text[i + 1 : end], text[i + 1 : end], i))
            i = end + 1
        else:
            pair = text[i : i + 2]
            if pair in SYMBOLS:
                tokens.append(Token("sym", pair, None, i))
                i += 2
            elif ch in SINGLE:
                tokens.append(Token("sym", ch, None, i))
                i += 1
            else:
                raise QueryError(f"Unexpected character {ch!r} at {i + 1}.")
    tokens.append(Token("end", "", None, n))
    return tokens


def _string(text: str, i: int) -> tuple[str, int]:
    quote = text[i]
    out: list[str] = []
    i += 1
    while i < len(text):
        ch = text[i]
        if ch == quote:
            return "".join(out), i + 1
        if ch == "\\" and i + 1 < len(text):
            nxt = text[i + 1]
            if nxt == "u" and re.fullmatch(r"[0-9a-fA-F]{4}", text[i + 2 : i + 6] or ""):
                out.append(chr(int(text[i + 2 : i + 6], 16)))
                i += 6
                continue
            out.append(ESCAPES.get(nxt, nxt))
            i += 2
            continue
        out.append(ch)
        i += 1
    raise QueryError("A string is never closed.")


# ---- parser ----------------------------------------------------------------------------------


CMP_SYMBOLS = {
    "=": "eq",
    "==": "eq",
    "!=": "ne",
    "<": "lt",
    "<=": "le",
    ">": "gt",
    ">=": "ge",
    "~": "fuzzy",
    "!~": "nfuzzy",
}
CMP_WORDS = {
    "CONTAINS": "contains",
    "CONTAINSNOT": "ncontains",
    "CONTAINSALL": "all",
    "CONTAINSANY": "any",
    "IN": "in",
    "INSIDE": "in",
    "NOTINSIDE": "nin",
}


class Parser:
    def __init__(self, text: str, params: dict[str, Any] | None = None) -> None:
        self.tokens = tokenize(text)
        self.i = 0
        self.params = params or {}

    # -- helpers --

    @property
    def tok(self) -> Token:
        return self.tokens[self.i]

    def next(self) -> Token:
        token = self.tokens[self.i]
        if token.kind != "end":
            self.i += 1
        return token

    def at_word(self, *words: str) -> bool:
        return self.tok.kind == "name" and self.tok.text.upper() in words

    def at_sym(self, *symbols: str) -> bool:
        return self.tok.kind == "sym" and self.tok.text in symbols

    def word(self, *words: str) -> str:
        if not self.at_word(*words):
            raise self.error(" or ".join(words))
        return self.next().text.upper()

    def maybe_word(self, *words: str) -> bool:
        if self.at_word(*words):
            self.next()
            return True
        return False

    def sym(self, symbol: str) -> None:
        if not self.at_sym(symbol):
            raise self.error(repr(symbol))
        self.next()

    def maybe_sym(self, symbol: str) -> bool:
        if self.at_sym(symbol):
            self.next()
            return True
        return False

    def error(self, expected: str) -> QueryError:
        token = self.tok
        found = "the end of the query" if token.kind == "end" else repr(token.text)
        return QueryError(f"Expected {expected} but found {found} (at {token.pos + 1}).")

    def name(self, what: str = "a name") -> str:
        token = self.tok
        if token.kind != "name" or not NAME.fullmatch(token.text):
            raise self.error(what)
        self.next()
        return token.text

    def path(self) -> Path:
        parts = [self.name("a field name")]
        while self.at_sym("."):
            self.next()
            parts.append(self.name("a field name"))
        if len(parts) > MAX_PATH_PARTS:
            raise QueryError(f"Field paths are at most {MAX_PATH_PARTS} levels deep.")
        return tuple(parts)

    def target(self) -> tuple[str, str | None]:
        table = self.name("a table name")
        key: str | None = None
        if self.maybe_sym(":"):
            token = self.next()
            if token.kind == "param":
                raw = self.param(token)
                key = str(raw) if isinstance(raw, str | int) and not isinstance(raw, bool) else ""
            elif token.kind in {"name", "string", "number"}:
                key = str(token.value if token.kind != "number" else token.text)
            else:
                raise QueryError(f"Expected a record id after {table}: (at {token.pos + 1}).")
            if not KEY.fullmatch(key or ""):
                raise QueryError(
                    "Record ids are 1–128 letters, numbers, - or _ (like orders:ord_42)."
                )
        return table, key

    def int_value(self, what: str) -> int:
        value = self.value()
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise QueryError(f"{what} must be a whole number of 0 or more.")
        return value

    # -- values --

    def param(self, token: Token) -> Any:
        if token.value not in self.params:
            raise QueryError(f"The parameter ${token.value} has no value.")
        return self.params[token.value]

    def value(self, depth: int = 0) -> Any:
        if depth > MAX_DEPTH:
            raise QueryError(f"Values nest at most {MAX_DEPTH} levels deep.")
        token = self.tok
        if token.kind in {"string", "number"}:
            self.next()
            return token.value
        if token.kind == "param":
            self.next()
            return self.param(token)
        if token.kind == "sym" and token.text == "-":
            self.next()
            number = self.next()
            if number.kind != "number":
                raise QueryError(f"Expected a number after - (at {number.pos + 1}).")
            return -number.value
        if token.kind == "sym" and token.text == "[":
            self.next()
            items: list[Any] = []
            while not self.at_sym("]"):
                items.append(self.value(depth + 1))
                if not self.maybe_sym(","):
                    break
            self.sym("]")
            return items
        if token.kind == "sym" and token.text == "{":
            return self.object(depth)
        if token.kind == "name":
            upper = token.text.upper()
            if upper == "TRUE":
                self.next()
                return True
            if upper == "FALSE":
                self.next()
                return False
            if upper in {"NULL", "NONE"}:
                self.next()
                return None
            if upper in {"TIME", "RAND"}:
                return self.function()
        raise self.error("a value")

    def object(self, depth: int = 0) -> dict[str, Any]:
        self.sym("{")
        out: dict[str, Any] = {}
        while not self.at_sym("}"):
            token = self.next()
            if token.kind not in {"name", "string"}:
                raise QueryError(f"Expected a key in the object (at {token.pos + 1}).")
            self.sym(":")
            out[str(token.value)] = self.value(depth + 1)
            if not self.maybe_sym(","):
                break
        self.sym("}")
        return out

    def function(self) -> Any:
        group = self.next().text.lower()
        self.sym("::")
        fn = self.name("a function name").lower()
        self.sym("(")
        self.sym(")")
        if (group, fn) == ("time", "now"):
            return datetime.now(UTC).isoformat().replace("+00:00", "Z")
        if (group, fn) == ("rand", "uuid"):
            return str(uuid.uuid4())
        raise QueryError(f"Unknown function {group}::{fn}() (time::now() and rand::uuid() work).")

    def content(self) -> dict[str, Any]:
        value = self.value()
        if not isinstance(value, dict):
            raise QueryError("A record must be an object, like {name: 'Asha'}.")
        return value

    # -- conditions --

    def condition(self) -> Cond:
        items = [self.conjunction()]
        while self.at_word("OR") or self.at_sym("||"):
            self.next()
            items.append(self.conjunction())
        return items[0] if len(items) == 1 else Or(tuple(items))

    def conjunction(self) -> Cond:
        items = [self.negation()]
        while self.at_word("AND") or self.at_sym("&&"):
            self.next()
            items.append(self.negation())
        return items[0] if len(items) == 1 else And(tuple(items))

    def negation(self) -> Cond:
        if self.at_word("NOT") or self.at_sym("!"):
            self.next()
            return Not(self.negation())
        if self.maybe_sym("("):
            inner = self.condition()
            self.sym(")")
            return inner
        return self.comparison()

    def comparison(self) -> Cmp:
        path = self.path()
        token = self.tok
        op: str | None = None
        if token.kind == "sym" and token.text in CMP_SYMBOLS:
            self.next()
            op = CMP_SYMBOLS[token.text]
        elif self.at_word("IS"):
            self.next()
            op = "ne" if self.maybe_word("NOT") else "eq"
        elif self.at_word("NOT"):
            self.next()
            self.word("IN")
            op = "nin"
        elif token.kind == "name" and token.text.upper() in CMP_WORDS:
            self.next()
            op = CMP_WORDS[token.text.upper()]
        if op is None:
            raise self.error("a comparison such as =, !=, <, CONTAINS or IN")
        value = self.value()
        if value is None and op in {"eq", "ne"}:
            return Cmp(path, "none" if op == "eq" else "some")
        if op in {"in", "nin", "all", "any"} and not isinstance(value, list):
            raise QueryError(f"{token.text.upper()} needs a list, like ['a', 'b'].")
        if op in {"fuzzy", "nfuzzy"} and not isinstance(value, str):
            raise QueryError("~ compares with text.")
        if op in {"lt", "le", "gt", "ge"} and (
            isinstance(value, bool) or not isinstance(value, str | int | float)
        ):
            raise QueryError("<, <=, > and >= compare numbers, text or dates.")
        return Cmp(path, op, value)

    # -- statements --

    def parse(self) -> list[Statement]:
        statements: list[Statement] = []
        while True:
            while self.maybe_sym(";"):
                pass
            if self.tok.kind == "end":
                break
            statements.append(self.statement())
            if len(statements) > MAX_STATEMENTS:
                raise QueryError(f"At most {MAX_STATEMENTS} statements at a time.")
            if self.tok.kind != "end" and not self.at_sym(";"):
                raise self.error("; or the end of the query")
        if not statements:
            raise QueryError("The query is empty.")
        return statements

    def statement(self) -> Statement:
        verb = self.word(
            "SELECT", "CREATE", "INSERT", "UPDATE", "UPSERT", "DELETE", "DEFINE", "REMOVE", "INFO"
        )
        return getattr(self, f"_{verb.lower()}")()

    def _select(self) -> Select:
        select = Select(table="")
        if self.maybe_sym("*"):
            pass
        elif self.maybe_word("VALUE"):
            select.value = self.path()
        else:
            select.fields = []
            while True:
                if self.at_word("COUNT") and self.tokens[self.i + 1].text == "(":
                    self.next()
                    self.sym("(")
                    self.sym(")")
                    select.count = self.name("an alias") if self.maybe_word("AS") else "count"
                else:
                    path = self.path()
                    alias = self.name("an alias") if self.maybe_word("AS") else ".".join(path)
                    select.fields.append((path, alias))
                if not self.maybe_sym(","):
                    break
            if select.count and select.fields:
                raise QueryError("count() can't be mixed with other fields.")
            if select.count:
                select.fields = None
        self.word("FROM")
        select.table, select.key = self.target()
        while True:
            if self.maybe_word("WHERE"):
                select.where = self.condition()
            elif self.maybe_word("ORDER"):
                self.maybe_word("BY")
                while True:
                    path = self.path()
                    desc = False
                    if self.at_word("ASC", "DESC"):
                        desc = self.next().text.upper() == "DESC"
                    select.order.append((path, desc))
                    if not self.maybe_sym(","):
                        break
            elif self.maybe_word("LIMIT"):
                self.maybe_word("BY")
                select.limit = self.int_value("LIMIT")
            elif self.maybe_word("START"):
                self.maybe_word("AT")
                select.start = self.int_value("START")
            elif self.maybe_word("GROUP"):
                self.word("ALL")
            else:
                break
        return select

    def _sets(self) -> list[Assign]:
        sets: list[Assign] = []
        while True:
            path = self.path()
            token = self.next()
            if token.kind != "sym" or token.text not in {"=", "+=", "-="}:
                raise QueryError(f"Expected =, += or -= after {'.'.join(path)}.")
            sets.append(Assign(path, token.text, self.value()))
            if not self.maybe_sym(","):
                return sets

    def _create(self) -> Create:
        table, key = self.target()
        create = Create(table, key)
        if self.maybe_word("CONTENT"):
            create.content = self.content()
        elif self.maybe_word("SET"):
            create.sets = self._sets()
        return create

    def _insert(self) -> Insert:
        self.word("INTO")
        table = self.name("a table name")
        value = self.value()
        records = value if isinstance(value, list) else [value]
        if not records or not all(isinstance(item, dict) for item in records):
            raise QueryError("INSERT takes a record {...} or a list of records [{...}, ...].")
        return Insert(table, records)

    def _update(self, upsert: bool = False) -> Update:
        table, key = self.target()
        if upsert and key is None:
            raise QueryError("UPSERT needs a record id, like UPSERT orders:ord_42 SET ….")
        update = Update(table, key, mode="set", upsert=upsert)
        if self.maybe_word("SET"):
            update.sets = self._sets()
        elif self.maybe_word("MERGE"):
            update.mode, update.content = "merge", self.content()
        elif self.maybe_word("CONTENT"):
            update.mode, update.content = "content", self.content()
        elif not upsert:
            raise self.error("SET, MERGE or CONTENT")
        else:
            update.mode = "merge"
            update.content = {}
        if self.maybe_word("WHERE"):
            if upsert:
                raise QueryError("UPSERT works on one record id, without WHERE.")
            update.where = self.condition()
        return update

    def _upsert(self) -> Update:
        return self._update(upsert=True)

    def _delete(self) -> Delete:
        self.maybe_word("FROM")
        table, key = self.target()
        where = self.condition() if self.maybe_word("WHERE") else None
        return Delete(table, key, where)

    def _define(self) -> Statement:
        what = self.word("TABLE", "FIELD", "INDEX")
        if what == "TABLE":
            if_not_exists = False
            if self.maybe_word("IF"):
                self.word("NOT")
                self.word("EXISTS")
                if_not_exists = True
            table = self.name("a table name")
            mode: str | None = None
            while self.tok.kind == "name":
                upper = self.tok.text.upper()
                if upper in {"SCHEMALESS", "SCHEMAFULL", "SCHEMAFUL"}:
                    self.next()
                    mode = "schemaless" if upper == "SCHEMALESS" else "schemafull"
                elif upper in {"TYPE", "NORMAL", "ANY", "DROP"}:
                    self.next()  # accepted for compatibility; tables are always normal
                else:
                    break
            return DefineTable(table, mode, if_not_exists)
        if what == "FIELD":
            path = self.path()
            self.word("ON")
            self.maybe_word("TABLE")
            table = self.name("a table name")
            definition = DefineField(table, path, "any")
            while self.tok.kind == "name":
                if self.maybe_word("TYPE"):
                    definition.type = self.type_name()
                elif self.maybe_word("DEFAULT"):
                    definition.default, definition.has_default = self.value(), True
                else:
                    break
            return definition
        name = self.name("an index name")
        self.word("ON")
        self.maybe_word("TABLE")
        table = self.name("a table name")
        self.word("FIELDS", "COLUMNS")
        fields = [self.path()]
        while self.maybe_sym(","):
            fields.append(self.path())
        unique = self.maybe_word("UNIQUE")
        return DefineIndex(table, name, fields, unique)

    def type_name(self) -> str:
        base = self.name("a type").lower()
        if base in {"option", "array"} and self.maybe_sym("<"):
            inner = self.type_name()
            self.sym(">")
            return f"{base}<{inner}>"
        if base not in TYPES:
            raise QueryError(
                f"Unknown type {base} (use any, string, number, int, float, bool, datetime, "
                "object, array, array<type> or option<type>)."
            )
        return base

    def _remove(self) -> Remove:
        what = self.word("TABLE", "FIELD", "INDEX").lower()
        if what == "table":
            return Remove("table", self.name("a table name"))
        name = ".".join(self.path()) if what == "field" else self.name("an index name")
        self.word("ON")
        self.maybe_word("TABLE")
        return Remove(what, self.name("a table name"), name)

    def _info(self) -> Info:
        self.word("FOR")
        if self.maybe_word("DB", "DATABASE"):
            return Info(None)
        self.word("TABLE", "TB")
        return Info(self.name("a table name"))


def parse(text: str, params: dict[str, Any] | None = None) -> list[Statement]:
    """Parse a query into statements, with ``$params`` already in place."""
    if params is not None and not isinstance(params, dict):
        raise QueryError("Parameters must be a JSON object.")
    try:
        json.dumps(params or {})
    except (TypeError, ValueError) as exc:
        raise QueryError("Parameters must be plain JSON.") from exc
    return Parser(text, params).parse()
