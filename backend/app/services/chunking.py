from __future__ import annotations

import hashlib
import re
import unicodedata
from dataclasses import dataclass, field

from langchain_text_splitters import RecursiveCharacterTextSplitter

from app.core.config import get_settings
from app.services.pdf_parser import ExtractedElement, detect_language_safe

URL_REGEX = re.compile(r"https?://[^\s<>\"'\)\]]+", re.IGNORECASE)


@dataclass
class ChunkRecord:
    parent_id: str
    kind: str  # "text" | "table" | "image"
    page_number: int
    chunk_index: int
    text_for_embedding: str
    raw_content: str
    language: str
    token_estimate: int
    extracted_links: list[str] = field(default_factory=list)
    image_hash: str = ""


def _stable_id(*parts: object) -> str:
    raw = "|".join(str(p) for p in parts)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def normalize_unicode_nfc(text: str) -> str:
    """Normalizes Indic & multilingual Unicode scripts (e.g. Gujarati, Devanagari) to NFC."""
    return unicodedata.normalize("NFC", text).strip()


def _links(piece: str, annotations: set[str]) -> list[str]:
    urls = {u.rstrip(".,;") for u in URL_REGEX.findall(piece) if len(u) <= 2048}
    return sorted(urls | annotations)[:50]


def build_multimodal_chunks(
    source_id: str,
    content_hash: str,
    elements: list[ExtractedElement],
    image_captions: dict[str, str],
) -> list[ChunkRecord]:
    """
    Converts extracted PDF text, Markdown tables, and captioned images into
    link-aware, multilingual ChunkRecords with deterministic parent_id keys.
    """
    settings = get_settings()
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=settings.CHUNK_SIZE,
        chunk_overlap=settings.CHUNK_OVERLAP,
        separators=["\n\n", "\n", "। ", ". ", "? ", "! ", " ", ""],
    )

    chunks: list[ChunkRecord] = []
    chunk_idx = 0

    last_page = None
    for elem in elements:
        if elem.page_number != last_page:
            last_page = elem.page_number
            page_start = chunk_idx
        # Visible URLs belong to their own fragment. Preserve embedded PDF
        # hyperlinks whose destination isn't present in the displayed text.
        annotations = {link for link in elem.links if link not in elem.content}
        if elem.kind == "text":
            normalized = normalize_unicode_nfc(elem.content)
            if not normalized:
                continue
            pieces = splitter.split_text(normalized)
            for piece in pieces:
                piece_clean = piece.strip()
                if not piece_clean:
                    continue
                links = _links(piece_clean, annotations)
                parent_id = _stable_id(source_id, content_hash, "text", elem.page_number, chunk_idx - page_start)
                chunks.append(
                    ChunkRecord(
                        parent_id=parent_id,
                        kind="text",
                        page_number=elem.page_number,
                        chunk_index=chunk_idx,
                        text_for_embedding=piece_clean,
                        raw_content=piece_clean,
                        language=elem.language,
                        token_estimate=max(1, len(piece_clean) // 4),
                        extracted_links=links,
                    )
                )
                chunk_idx += 1

        elif elem.kind == "table":
            normalized = normalize_unicode_nfc(elem.content)
            if not normalized:
                continue
            table_pieces = [normalized]
            if len(normalized) > settings.CHUNK_SIZE * 2:
                # Retain column labels on subsequent rows without duplicating
                # the header in the first split or allowing oversized headers.
                rows = normalized.split("\n", 2)
                header = "\n".join(rows[:2])
                if len(rows) == 3 and len(header) < settings.CHUNK_SIZE:
                    table_pieces = [header + "\n" + body for body in splitter.split_text(rows[2])]
                else:
                    table_pieces = splitter.split_text(normalized)
            for piece in table_pieces:
                parent_id = _stable_id(source_id, content_hash, "table", elem.page_number, chunk_idx - page_start)
                chunks.append(
                    ChunkRecord(
                        parent_id=parent_id,
                        kind="table",
                        page_number=elem.page_number,
                        chunk_index=chunk_idx,
                        text_for_embedding=f"Table (Page {elem.page_number}):\n{piece}",
                        raw_content=piece,
                        language=elem.language,
                        token_estimate=max(1, len(piece) // 4),
                        extracted_links=_links(piece, annotations),
                    )
                )
                chunk_idx += 1

        elif elem.kind == "image":
            caption = image_captions.get(elem.image_hash, "").strip()
            parent_id = _stable_id(source_id, content_hash, "image", elem.page_number, elem.image_hash)
            chunks.append(
                ChunkRecord(
                    parent_id=parent_id,
                    kind="image",
                    page_number=elem.page_number,
                    chunk_index=chunk_idx,
                    text_for_embedding=f"Image description (Page {elem.page_number}): {caption}" if caption else "",
                    raw_content=caption,
                    language=detect_language_safe(caption, default="en"),
                    token_estimate=max(1, len(caption) // 4),
                    image_hash=elem.image_hash,
                )
            )
            chunk_idx += 1

    return chunks
