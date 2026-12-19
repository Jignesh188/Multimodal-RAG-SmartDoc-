from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from io import BytesIO
import shutil
import subprocess
import time
from functools import lru_cache
from typing import Any

import pymupdf as fitz
from langdetect import DetectorFactory, LangDetectException, detect
from PIL import Image

from app.core.logger import get_logger

DetectorFactory.seed = 0
logger = get_logger("pdf_parser")



@dataclass
class ExtractedElement:
    kind: str  # "text" | "table" | "image"
    page_number: int
    content: str = ""
    image_data: bytes = b""
    image_hash: str = ""
    language: str = "en"
    links: list[str] = field(default_factory=list)


@dataclass
class ParsedPDFResult:
    page_count: int
    next_page: int
    detected_language: str
    elements: list[ExtractedElement]
    warnings: set[str] = field(default_factory=set)


def detect_language_safe(text: str, default: str = "en") -> str:
    cleaned = text.strip()
    if len(cleaned) < 20:
        return default
    try:
        return str(detect(cleaned))
    except LangDetectException:
        return default


def _table_to_markdown(rows: list[list[Any]]) -> str:
    if not rows:
        return ""
    cleaned_rows: list[list[str]] = []
    for row in rows:
        cleaned = [str(cell).replace("\n", " ").strip() if cell is not None else "" for cell in row]
        if any(cleaned):
            cleaned_rows.append(cleaned)
    if len(cleaned_rows) < 2:
        return ""

    col_count = max(len(r) for r in cleaned_rows)
    if col_count < 2:
        return ""
    padded = [r + [""] * (col_count - len(r)) for r in cleaned_rows]
    header = "| " + " | ".join(padded[0]) + " |"
    separator = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in padded[1:]]
    return "\n".join([header, separator, *body])


def _overlap_ratio(a: fitz.Rect, b: fitz.Rect) -> float:
    inter = a & b
    if inter.is_empty:
        return 0.0
    area_a = max(1.0, a.width * a.height)
    return (inter.width * inter.height) / area_a


class InvalidPDF(ValueError):
    """Safe diagnostic for the uploader."""


def render(page, rect):
    scale = min(150 / 72, 2000 / max(1, rect.width, rect.height))
    pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), clip=rect, colorspace=fitz.csRGB)
    return pix.tobytes("jpeg")


@lru_cache(maxsize=1)
def ocr_available():
    return bool(shutil.which("tesseract"))


def ocr(image: bytes) -> str:
    if not ocr_available():
        return ""
    try:
        result = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "eng+hin+guj"],
            input=image, capture_output=True, timeout=25, check=True,
        )
        return result.stdout.decode("utf-8", errors="replace").strip()
    except (subprocess.SubprocessError, OSError):
        return ""


def page_text(page):
    # Reconstructing every line from sorted words is expensive for books.
    # When blocks are already in reading order, keep MuPDF's native line breaks.
    textpage = page.get_textpage(flags=fitz.TEXTFLAGS_TEXT)
    blocks = textpage.extractBLOCKS()
    if all(a[3] <= b[1] + 1 for a, b in zip(blocks, blocks[1:])):
        return "\n".join(block[4] for block in blocks).strip()
    return page.get_text("text", sort=True, textpage=textpage).strip()


def parse_pdf_multimodal(pdf: bytes, source_id: str, start: int = 0, count: int = 512) -> ParsedPDFResult:
    """Parse a bounded page range in memory. No PDF or image paths are created."""
    elements = []
    warnings = set()
    samples = []
    assets = {}
    image_cache = {}
    total_images = total_text = 0

    try:
        doc = fitz.open(stream=pdf, filetype="pdf")
    except (RuntimeError, ValueError, fitz.FileDataError) as exc:
        raise InvalidPDF("The PDF is damaged or unreadable.") from exc

    with doc:
        if doc.needs_pass:
            raise InvalidPDF("Remove the PDF password before uploading.")
        page_count = len(doc)
        if not page_count:
            raise InvalidPDF("This PDF contains no pages.")
        if not 0 <= start < page_count or count < 1:
            raise InvalidPDF("Invalid PDF processing range.")

        deadline = time.monotonic() + 10
        next_page = start
        for index in range(start, min(start + count, page_count)):
            if index > start and (time.monotonic() >= deadline or total_text >= 3_000_000
                                  or total_images >= 16 * 1024 * 1024 or len(assets) >= 24):
                break
            page = doc[index]
            number = page.number + 1
            next_page = index + 1
            seen = set()

            def add_image(data):
                nonlocal total_images
                digest = hashlib.sha256(data).hexdigest()
                if digest in seen:
                    return
                if digest not in assets:
                    total_images += len(data)
                    if total_images > 96 * 1024 * 1024 or len(assets) >= 600 or len(data) > 4_000_000:
                        raise InvalidPDF("This PDF contains too much image data. Split it into smaller PDFs.")
                    assets[digest] = data
                seen.add(digest)
                elements.append(ExtractedElement("image", number, image_data=assets[digest], image_hash=digest))

            text = page_text(page)
            images = page.get_images(full=True)
            if any(w * h > 32_000_000 for _, _, w, h, *_ in images):
                raise InvalidPDF("An embedded image exceeds the processing limit.")
            drawings = page.get_drawings()
            if not text and not images and not drawings:
                continue
            if len(text) < 40 and (images or drawings):
                scan = render(page, page.rect)
                with Image.open(BytesIO(scan)) as im:
                    if im.convert("L").getextrema()[0] >= 248:
                        continue
                recognized = ocr(scan)
                if len(recognized) > len(text):
                    text = recognized
                add_image(scan)
            links = {link["uri"] for link in page.get_links()
                     if (link.get("uri") or "").startswith(("https://", "http://"))}
            links = sorted(link for link in links if len(link) <= 2048)[:50]
            if text:
                if len(samples) < 5:
                    samples.append(text[:1000])
                total_text += len(text)
                elements.append(ExtractedElement("text", number, text, language=detect_language_safe(text[:1000]), links=links))

            table_rects = []
            # A lone isolated straight rule cannot enclose cells. Keep the
            # full detector for paths, rectangles, grids and ambiguous cases.
            single_rule = (len(drawings) == 1 and len(drawings[0]["items"]) == 1
                           and drawings[0]["items"][0][0] == "l")
            if drawings and text and not single_rule:
                try:
                    tables = page.find_tables()
                    for table in tables.tables:
                        md = _table_to_markdown(table.extract())
                        if md:
                            total_text += len(md)
                            table_rects.append(fitz.Rect(table.bbox))
                            elements.append(ExtractedElement("table", number, md, language=detect_language_safe(md), links=links))
                except Exception:
                    warnings.add("Some tables could not be extracted.")
                    logger.warning("Table extraction skipped source=%s page=%d", source_id, number)
            if total_text > 5_000_000:
                raise InvalidPDF("Too much extracted text. Split the PDF into smaller files.")
            if seen:
                continue  # the complete low-text page already includes the figures
            for info in images:
                if min(info[2:4]) < 80:
                    continue
                if info[0] in image_cache:
                    add_image(image_cache[info[0]])
                    continue
                try:
                    raw = doc.extract_image(info[0])["image"]
                    with Image.open(BytesIO(raw)) as im:
                        im.thumbnail((1400, 1400))
                        out = BytesIO()
                        im.convert("RGB").save(out, format="JPEG", quality=85)
                except (OSError, ValueError, TypeError, KeyError, RuntimeError):
                    warnings.add("Some images could not be extracted.")
                    logger.warning("Image extraction skipped source=%s page=%d", source_id, number)
                    continue
                data = out.getvalue()
                add_image(data)
                image_cache[info[0]] = assets[hashlib.sha256(data).hexdigest()]
            if drawings:
                for rect in page.cluster_drawings():
                    if min(rect.width, rect.height) < 100:
                        continue
                    if any(_overlap_ratio(rect, t) >= 0.4 for t in table_rects):
                        continue
                    add_image(render(page, (rect + (-12, -12, 12, 12)) & page.rect))

    if not elements and start == 0 and next_page == page_count:
        raise InvalidPDF("No readable content was found in this PDF.")
    return ParsedPDFResult(page_count, next_page, detect_language_safe("\n".join(samples)), elements, warnings)
