from __future__ import annotations

import asyncio
import base64
from io import BytesIO
from pathlib import Path

import httpx
from PIL import Image

from app.core.config import get_settings
from app.core.logger import get_logger
from app.services.pdf_parser import ExtractedElement

logger = get_logger("vision_captioner")


def image_to_data_url(image_path: str | Path, max_edge: int = 1280) -> str:
    """Resizes image and encodes as base64 JPEG data URL for multimodal LLM calls."""
    with Image.open(image_path) as img:
        img = img.convert("RGB")
        img.thumbnail((max_edge, max_edge))
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=85, optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
    return f"data:image/jpeg;base64,{b64}"


async def caption_single_image(image_path: str, page_number: int) -> str:
    """Generates a searchable, evidence-focused description for an extracted PDF image."""
    settings = get_settings()
    if not settings.GROQ_API_KEY:
        return f"Extracted visual element on page {page_number}."

    data_url = image_to_data_url(image_path)
    payload = {
        "model": settings.GROQ_VISION_MODEL,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": (
                            "Describe this document image for a multimodal retrieval system. "
                            "Capture the visible subject, chart axes, data values, labels, legends, "
                            "architecture flow, table headings, and any readable text in any language. "
                            "Do not invent illegible numbers. Be concise and information-rich."
                        ),
                    },
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            }
        ],
        "max_tokens": 450,
        "temperature": 0.1,
    }

    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.post(
                "https://api.groq.com/openai/v1/chat/completions",
                headers={
                    "Authorization": f"Bearer {settings.GROQ_API_KEY}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
            resp.raise_for_status()
            data = resp.json()
            caption = data["choices"][0]["message"]["content"].strip()
            logger.info("Captioned image on page=%d (%d chars)", page_number, len(caption))
            return caption
    except Exception as exc:
        logger.warning("Image captioning fallback page=%d error=%s", page_number, exc)
        return f"Document figure or diagram on page {page_number}."


async def caption_pdf_images(elements: list[ExtractedElement]) -> dict[str, str]:
    """Captions all unique image elements concurrently with a bounded semaphore."""
    image_elements = [e for e in elements if e.kind == "image" and e.image_path]
    if not image_elements:
        return {}

    settings = get_settings()
    semaphore = asyncio.Semaphore(max(1, settings.MAX_CONCURRENT_IMAGE_CAPTIONS))

    async def _worker(elem: ExtractedElement) -> tuple[str, str]:
        async with semaphore:
            caption = await caption_single_image(elem.image_path, elem.page_number)
            return elem.image_hash, caption

    results = await asyncio.gather(*(_worker(e) for e in image_elements))
    return {img_hash: caption for img_hash, caption in results}
