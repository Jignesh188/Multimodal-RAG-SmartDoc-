from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Any

import pymupdf as fitz
from langdetect import DetectorFactory, LangDetectException, detect
from PIL import Image

from app.core.logger import get_logger

DetectorFactory.seed = 0
logger = get_logger("pdf_parser")

URL_REGEX = re.compile(r"https?://[^\s<>\"'\)\]]+", re.IGNORECASE)


@dataclass
class ExtractedElement:
    kind: str  # "text" | "table" | "image"
    page_number: int
    content: str = ""
    image_path: str = ""
    image_hash: str = ""
    language: str = "en"
    links: list[str] = field(default_factory=list)


@dataclass
class ParsedPDFResult:
    page_count: int
    detected_language: str
    elements: list[ExtractedElement]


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


def parse_pdf_multimodal(
    pdf_path: Path,
    images_output_dir: Path,
    source_id: str,
) -> ParsedPDFResult:
    """
    Extracts text, Markdown tables (PyMuPDF find_tables), embedded raster images,
    and vector-drawn figures (PyMuPDF cluster_drawings) from a PDF.
    - Deduplicates repeated images in O(1) using SHA-256.
    - Renders scanned/low-text pages as images so scanned Indic text is preserved.
    """
    images_output_dir.mkdir(parents=True, exist_ok=True)
    elements: list[ExtractedElement] = []
    seen_image_hashes: set[str] = set()
    all_text_samples: list[str] = []

    doc = fitz.open(str(pdf_path))
    page_count = len(doc)

    try:
        for page_idx in range(page_count):
            page_num = page_idx + 1
            page = doc[page_idx]

            # 1. Extract page hyperlinks
            page_links: set[str] = set()
            for link in page.get_links():
                uri = link.get("uri")
                if uri and uri.startswith(("http://", "https://")):
                    page_links.add(uri)

            # 2. Extract page text
            raw_text = page.get_text("text") or ""
            for match in URL_REGEX.findall(raw_text):
                page_links.add(match.rstrip(".,;"))

            clean_text = raw_text.strip()
            if clean_text:
                all_text_samples.append(clean_text[:1000])
                page_lang = detect_language_safe(clean_text)
                elements.append(
                    ExtractedElement(
                        kind="text",
                        page_number=page_num,
                        content=clean_text,
                        language=page_lang,
                        links=sorted(page_links),
                    )
                )

            # 3. Extract structured tables via PyMuPDF find_tables()
            table_rects: list[fitz.Rect] = []
            try:
                found_tables = page.find_tables()
                for tbl in getattr(found_tables, "tables", []) or []:
                    table_rects.append(fitz.Rect(tbl.bbox))
                    md_table = _table_to_markdown(tbl.extract())
                    if md_table:
                        elements.append(
                            ExtractedElement(
                                kind="table",
                                page_number=page_num,
                                content=md_table,
                                language=detect_language_safe(md_table),
                                links=sorted(page_links),
                            )
                        )
            except Exception as exc:
                logger.warning("Table extraction warning p=%d source_id=%s: %s", page_num, source_id, exc)

            # 4. Extract embedded raster images
            page_images = page.get_images(full=True)
            extracted_on_page = 0
            for img_idx, img_info in enumerate(page_images):
                xref = img_info[0]
                try:
                    base_img = doc.extract_image(xref)
                    img_bytes = base_img["image"]
                    img_hash = hashlib.sha256(img_bytes).hexdigest()
                    if img_hash in seen_image_hashes:
                        continue

                    with Image.open(BytesIO(img_bytes)) as pil_img:
                        w, h = pil_img.size
                        if w < 80 or h < 80:
                            continue
                        pil_img = pil_img.convert("RGB")
                        pil_img.thumbnail((1400, 1400))
                        out_name = f"{source_id}_p{page_num}_img{img_idx + 1}_{img_hash[:8]}.jpg"
                        out_path = images_output_dir / out_name
                        pil_img.save(out_path, format="JPEG", quality=85, optimize=True)

                    seen_image_hashes.add(img_hash)
                    extracted_on_page += 1
                    elements.append(
                        ExtractedElement(
                            kind="image",
                            page_number=page_num,
                            image_path=str(out_path),
                            image_hash=img_hash,
                        )
                    )
                except Exception as exc:
                    logger.debug("Skipping unreadable image xref=%s p=%d: %s", xref, page_num, exc)

            # 5. Extract vector-drawn figures (charts, attention maps, diagrams) via cluster_drawings()
            try:
                clusters = page.cluster_drawings()
                for c_idx, rect in enumerate(clusters):
                    if rect.width < 100 or rect.height < 100:
                        continue  # Ignore thin rules/lines
                    if any(_overlap_ratio(rect, t_rect) >= 0.4 for t_rect in table_rects):
                        continue  # Ignore table border drawings

                    # Add small padding around the vector figure so labels aren't clipped
                    padded = fitz.Rect(
                        max(page.rect.x0, rect.x0 - 12),
                        max(page.rect.y0, rect.y0 - 12),
                        min(page.rect.x1, rect.x1 + 12),
                        min(page.rect.y1, rect.y1 + 12),
                    )
                    pix = page.get_pixmap(clip=padded, dpi=150)
                    img_bytes = pix.tobytes("jpeg")
                    img_hash = hashlib.sha256(img_bytes).hexdigest()
                    if img_hash in seen_image_hashes:
                        continue

                    out_name = f"{source_id}_p{page_num}_vec{c_idx + 1}_{img_hash[:8]}.jpg"
                    out_path = images_output_dir / out_name
                    out_path.write_bytes(img_bytes)
                    seen_image_hashes.add(img_hash)
                    extracted_on_page += 1
                    elements.append(
                        ExtractedElement(
                            kind="image",
                            page_number=page_num,
                            image_path=str(out_path),
                            image_hash=img_hash,
                        )
                    )
            except Exception as exc:
                logger.debug("Vector drawing cluster skip p=%d: %s", page_num, exc)

            # 6. Scanned/image-only page fallback
            if len(clean_text) < 40 and extracted_on_page == 0:
                pix = page.get_pixmap(dpi=150)
                img_bytes = pix.tobytes("jpeg")
                img_hash = hashlib.sha256(img_bytes).hexdigest()
                if img_hash not in seen_image_hashes:
                    out_name = f"{source_id}_p{page_num}_render_{img_hash[:8]}.jpg"
                    out_path = images_output_dir / out_name
                    out_path.write_bytes(img_bytes)
                    seen_image_hashes.add(img_hash)
                    elements.append(
                        ExtractedElement(
                            kind="image",
                            page_number=page_num,
                            image_path=str(out_path),
                            image_hash=img_hash,
                        )
                    )
    finally:
        doc.close()

    doc_lang = detect_language_safe("\n".join(all_text_samples[:5]))
    logger.info(
        "Parsed PDF source_id=%s pages=%d elements=%d lang=%s",
        source_id,
        page_count,
        len(elements),
        doc_lang,
    )
    return ParsedPDFResult(
        page_count=page_count,
        detected_language=doc_lang,
        elements=elements,
    )
