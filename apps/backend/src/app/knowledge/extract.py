"""Text from documents: PDF, Word (.docx, .doc), OpenDocument, RTF, CSV, JSON, Markdown, HTML.

Everything runs locally with free libraries (Agno's PDF reader over pypdf,
python-docx, the standard library). Archives are checked before they're opened
so a small upload can't expand into gigabytes. A file Atlas can't read raises
``ExtractionError`` with a message that is safe to show.
"""

from __future__ import annotations

import csv
import io
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path
from xml.etree import ElementTree

MAX_UNZIPPED_BYTES = 60 * 1024 * 1024
MAX_PDF_PAGES = 2000
MAX_CSV_ROWS = 50_000

# Extension -> content type Atlas stores. The extension decides: browsers send
# all sorts of MIME types for Office files.
FORMATS: dict[str, str] = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".rtf": "application/rtf",
    ".csv": "text/csv",
    ".json": "application/json",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".html": "text/html",
    ".htm": "text/html",
}
ACCEPT = ",".join(sorted(FORMATS))
_CONTENT_TYPES = {value: key for key, value in FORMATS.items()}
_CONTENT_TYPES.update({"text/x-markdown": ".md", "application/x-rtf": ".rtf", "text/rtf": ".rtf"})


class ExtractionError(ValueError):
    """The document can't be read; the message is safe to show."""


@dataclass(frozen=True, slots=True)
class Extracted:
    text: str
    content_type: str
    title: str | None = None


def suffix_for(filename: str, content_type: str | None = None) -> str:
    suffix = Path(filename or "").suffix.lower()
    if suffix in FORMATS:
        return suffix
    base = (content_type or "").split(";")[0].strip().lower()
    if base in _CONTENT_TYPES:
        return _CONTENT_TYPES[base]
    raise ExtractionError(
        "Unsupported file type. Use PDF, Word (.docx, .doc), OpenDocument (.odt), RTF, CSV, "
        "JSON, Markdown, text or HTML."
    )


def extract(data: bytes, filename: str, content_type: str | None = None) -> Extracted:
    suffix = suffix_for(filename, content_type)
    if not data:
        raise ExtractionError("The file is empty")
    reader = _READERS[suffix]
    try:
        text, title = reader(data)
    except ExtractionError:
        raise
    except Exception as exc:  # malformed files: one plain message, never parser internals
        raise ExtractionError(f"Couldn't read this {suffix[1:].upper()} file") from exc
    text = _tidy(text)
    if not text:
        raise ExtractionError("The document has no text to index")
    return Extracted(text=text, content_type=FORMATS[suffix], title=title)


# ---- readers ---------------------------------------------------------------------------------


def _decode(data: bytes) -> str:
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")


def _plain(data: bytes) -> tuple[str, str | None]:
    return _decode(data), None


def _json(data: bytes) -> tuple[str, str | None]:
    return _decode(data), None


def _csv(data: bytes) -> tuple[str, str | None]:
    text = _decode(data)
    try:
        dialect: type[csv.Dialect] | csv.Dialect = csv.Sniffer().sniff(text[:4096], ",;\t|")
    except csv.Error:
        dialect = csv.excel
    rows = csv.reader(io.StringIO(text), dialect)
    header = next(rows, None)
    if not header:
        return "", None
    names = [name.strip() or f"column {index + 1}" for index, name in enumerate(header)]
    lines = []
    for count, row in enumerate(rows):
        if count >= MAX_CSV_ROWS:
            raise ExtractionError(f"The CSV has more than {MAX_CSV_ROWS:,} rows")
        cells = [
            f"{names[index] if index < len(names) else f'column {index + 1}'}: {value.strip()}"
            for index, value in enumerate(row)
            if value.strip()
        ]
        if cells:
            # One row per line, each value named, so a chunk keeps its meaning.
            lines.append("; ".join(cells))
    return "\n".join(lines), None


def _pdf(data: bytes) -> tuple[str, str | None]:
    from agno.knowledge.reader.pdf_reader import PDFReader
    from pypdf import PdfReader

    probe = PdfReader(io.BytesIO(data))
    if probe.is_encrypted:
        raise ExtractionError("The PDF is password protected")
    if len(probe.pages) > MAX_PDF_PAGES:
        raise ExtractionError(f"The PDF has more than {MAX_PDF_PAGES:,} pages")
    title = None
    if probe.metadata and probe.metadata.title:
        title = str(probe.metadata.title).strip() or None
    documents = PDFReader(chunk=False, split_on_pages=True).read(io.BytesIO(data), name="document")
    text = "\n\n".join(document.content for document in documents if document.content)
    if not text.strip():
        raise ExtractionError("The PDF has no text layer (scanned pages need OCR first)")
    return text, title


def _check_zip(data: bytes) -> zipfile.ZipFile:
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise ExtractionError("The file is damaged or not what its name says") from exc
    if sum(item.file_size for item in archive.infolist()) > MAX_UNZIPPED_BYTES:
        raise ExtractionError("The document expands to more than 60 MB")
    return archive


def _docx(data: bytes) -> tuple[str, str | None]:
    import docx

    _check_zip(data)
    document = docx.Document(io.BytesIO(data))
    parts = [paragraph.text for paragraph in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells]
            if any(cells):
                parts.append(" | ".join(cells))
    title = (document.core_properties.title or "").strip() or None
    return "\n".join(parts), title


_ODF_TEXT = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"


def _odt(data: bytes) -> tuple[str, str | None]:
    archive = _check_zip(data)
    try:
        content = archive.read("content.xml")
    except KeyError as exc:
        raise ExtractionError("The OpenDocument file has no content") from exc
    root = ElementTree.fromstring(content)  # noqa: S314 - expat refuses entity expansion bombs
    parts: list[str] = []
    for element in root.iter():
        if element.tag in (f"{{{_ODF_TEXT}}}p", f"{{{_ODF_TEXT}}}h"):
            parts.append("".join(element.itertext()))
    return "\n".join(parts), None


_RTF_DESTINATIONS = {
    "aftncn", "aftnsep", "aftnsepc", "annotation", "atnauthor", "atndate", "atnicn", "atnid",
    "atnparent", "atnref", "atntime", "atrfend", "atrfstart", "author", "background", "bkmkend",
    "bkmkstart", "buptim", "colortbl", "comment", "company", "creatim", "doccomm", "fonttbl",
    "footer", "footerf", "footerl", "footerr", "footnote", "ftncn", "ftnsep", "ftnsepc",
    "generator", "header", "headerf", "headerl", "headerr", "info", "keywords", "listtable",
    "listoverridetable", "manager", "nextfile", "object", "operator", "pict", "printim",
    "private", "revtim", "rsidtbl", "rxe", "stylesheet", "subject", "tc", "template", "themedata",
    "title", "txe", "xe", "xmlnstbl", "datastore", "latentstyles", "colorschememapping",
}  # fmt: skip
_RTF_SPECIAL = {
    "par": "\n", "sect": "\n\n", "page": "\n\n", "line": "\n", "tab": "\t", "emdash": "\u2014",
    "endash": "\u2013", "emspace": "\u2003", "enspace": "\u2002", "bullet": "\u2022",
    "lquote": "\u2018", "rquote": "\u2019", "ldblquote": "\u201c", "rdblquote": "\u201d",
    "row": "\n", "cell": " | ",
}  # fmt: skip
_RTF_TOKEN = re.compile(
    r"\\([a-z]{1,32})(-?\d{1,10})?[ ]?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|[\r\n]+|(.)",
    re.IGNORECASE,
)


def _rtf(data: bytes) -> tuple[str, str | None]:
    """Plain text from RTF: skips font, colour, style and other non-text groups."""
    text = data.decode("latin-1")
    if not text.lstrip().startswith("{\\rtf"):
        raise ExtractionError("The file is not RTF")
    stack: list[tuple[int, bool]] = []
    ignorable = False
    skip_bytes = 0
    unicode_skip = 1
    out: list[str] = []
    for match in _RTF_TOKEN.finditer(text):
        word, arg, hexcode, char, brace, plain = match.groups()
        if brace:
            skip_bytes = 0
            if brace == "{":
                stack.append((unicode_skip, ignorable))
            elif stack:
                unicode_skip, ignorable = stack.pop()
        elif char:
            skip_bytes = 0
            if char == "~":
                if not ignorable:
                    out.append("\xa0")
            elif char in "{}\\":
                if not ignorable:
                    out.append(char)
            elif char == "*":
                ignorable = True
        elif word:
            skip_bytes = 0
            lowered = word.lower()
            if lowered in _RTF_DESTINATIONS:
                ignorable = True
            elif ignorable:
                pass
            elif lowered in _RTF_SPECIAL:
                out.append(_RTF_SPECIAL[lowered])
            elif lowered == "uc":
                unicode_skip = int(arg or 1)
            elif lowered == "u" and arg is not None:
                code = int(arg)
                out.append(chr(code + 0x10000 if code < 0 else code))
                skip_bytes = unicode_skip
        elif hexcode:
            if skip_bytes > 0:
                skip_bytes -= 1
            elif not ignorable:
                out.append(bytes([int(hexcode, 16)]).decode("cp1252", errors="replace"))
        elif plain:
            if skip_bytes > 0:
                skip_bytes -= 1
            elif not ignorable:
                out.append(plain)
    return "".join(out), None


_DOC_WIDE = re.compile(rb"(?:[\x09\x0a\x0d\x20-\x7e\xa0-\xff]\x00){20,}")
_DOC_NARROW = re.compile(rb"[\x20-\x7e\r\n\t\xa0-\xff]{40,}")
_DOC_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"


def _looks_like_prose(text: str) -> bool:
    letters = sum(ch.isalpha() or ch.isspace() for ch in text)
    return len(text.strip()) >= 20 and letters / max(1, len(text)) > 0.8 and " " in text


def _doc(data: bytes) -> tuple[str, str | None]:
    """Best effort for legacy Word 97-2003 files: the text runs inside the binary.

    Word keeps the body as UTF-16 or single-byte runs; formatting and style
    names are mostly filtered out by keeping only runs that read like prose.
    """
    if not data.startswith(_DOC_MAGIC):
        raise ExtractionError("The file is not a Word 97-2003 document")
    runs: list[str] = []
    for match in _DOC_WIDE.finditer(data):
        candidate = match.group(0).decode("utf-16-le", errors="ignore")
        if _looks_like_prose(candidate):
            runs.append(candidate)
    if not runs:
        for match in _DOC_NARROW.finditer(data):
            candidate = match.group(0).decode("cp1252", errors="replace")
            if _looks_like_prose(candidate):
                runs.append(candidate)
    text = "\n".join(dict.fromkeys(run.replace("\r", "\n") for run in runs))
    if len(text.strip()) < 20:
        raise ExtractionError(
            "Couldn't read text from this .doc file; save it as .docx and upload it again"
        )
    return text, None


def _html(data: bytes) -> tuple[str, str | None]:
    return html_text(_decode(data))


def html_text(html: str, url: str | None = None) -> tuple[str, str | None]:
    """Main text and title of a web page (boilerplate like menus is dropped)."""
    import trafilatura
    from bs4 import BeautifulSoup

    text = trafilatura.extract(html, url=url, include_tables=True) or ""
    soup = BeautifulSoup(html, "lxml")
    title = soup.title.get_text(" ", strip=True)[:300] if soup.title else None
    if not text.strip():
        for tag in soup(["script", "style", "noscript", "nav", "footer", "header", "svg"]):
            tag.decompose()
        text = soup.get_text("\n", strip=True)
    return text, title or None


_READERS = {
    ".pdf": _pdf,
    ".docx": _docx,
    ".doc": _doc,
    ".odt": _odt,
    ".rtf": _rtf,
    ".csv": _csv,
    ".json": _json,
    ".md": _plain,
    ".markdown": _plain,
    ".txt": _plain,
    ".html": _html,
    ".htm": _html,
}

_SPACES = re.compile(r"[ \t\xa0]+")
_BLANKS = re.compile(r"\n{3,}")


def _tidy(text: str) -> str:
    text = text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    text = "\n".join(_SPACES.sub(" ", line).strip() for line in text.split("\n"))
    return _BLANKS.sub("\n\n", text).strip()
