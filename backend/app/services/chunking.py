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
    image_path: str = ""
    image_hash: str = ""


def _stable_id(*parts: object) -> str:
    raw = "|".join(str(p) for p in parts)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def normalize_unicode_nfc(text: str) -> str:
    """Normalizes Indic & multilingual Unicode scripts (e.g. Gujarati, Devanagari) to NFC."""
    return unicodedata.normalize("NFC", text).strip()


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

    for elem in elements:
        if elem.kind == "text":
            normalized = normalize_unicode_nfc(elem.content)
            if not normalized:
                continue
            pieces = splitter.split_text(normalized)
            for piece in pieces:
                piece_clean = piece.strip()
                if not piece_clean:
                    continue
                links = sorted(set(elem.links) | {u.rstrip(".,;") for u in URL_REGEX.findall(piece_clean)})
                lang = detect_language_safe(piece_clean, default=elem.language)
                parent_id = _stable_id(source_id, content_hash, "text", elem.page_number, chunk_idx)
                chunks.append(
                    ChunkRecord(
                        parent_id=parent_id,
                        kind="text",
                        page_number=elem.page_number,
                        chunk_index=chunk_idx,
                        text_for_embedding=piece_clean,
                        raw_content=piece_clean,
                        language=lang,
                        token_estimate=max(1, len(piece_clean) // 4),
                        extracted_links=links,
                    )
                )
                chunk_idx += 1

        elif elem.kind == "table":
            normalized = normalize_unicode_nfc(elem.content)
            if not normalized:
                continue
            # Keep compact tables whole; split oversized tables cleanly by lines
            table_pieces = (
                [normalized]
                if len(normalized) <= settings.CHUNK_SIZE * 2
                else splitter.split_text(normalized)
            )
            for piece in table_pieces:
                parent_id = _stable_id(source_id, content_hash, "table", elem.page_number, chunk_idx)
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
                        extracted_links=elem.links,
                    )
                )
                chunk_idx += 1

        elif elem.kind == "image":
            caption = image_captions.get(elem.image_hash, "").strip()
            if not caption:
                caption = f"Visual figure or scanned content on page {elem.page_number}."
            parent_id = _stable_id(source_id, content_hash, "image", elem.page_number, elem.image_hash)
            chunks.append(
                ChunkRecord(
                    parent_id=parent_id,
                    kind="image",
                    page_number=elem.page_number,
                    chunk_index=chunk_idx,
                    text_for_embedding=f"Image description (Page {elem.page_number}): {caption}",
                    raw_content=caption,
                    language=detect_language_safe(caption, default="en"),
                    token_estimate=max(1, len(caption) // 4),
                    image_path=elem.image_path,
                    image_hash=elem.image_hash,
                )
            )
            chunk_idx += 1

    return chunks
