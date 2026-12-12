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
    """Resizes image and encodes as base64 JPEG data URL for OpenRouter VLM calls."""
    with Image.open(image_path) as img:
        img = img.convert("RGB")
        img.thumbnail((max_edge, max_edge))
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=85, optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
    return f"data:image/jpeg;base64,{b64}"


async def caption_single_image(image_path: str, page_number: int, max_retries: int = 3) -> str:
    """Generates a searchable, evidence-focused description via OpenRouter Vision."""
    settings = get_settings()
    if not settings.OPENROUTER_API_KEY:
        return f"Extracted visual element on page {page_number}."

    data_url = image_to_data_url(image_path)
    prompt_text = (
        "Describe this document image for a multimodal retrieval system. "
        "Capture the visible subject, chart axes, data values, labels, legends, "
        "architecture flow, table headings, and any readable text in any language. "
        "Do not invent illegible numbers. Be concise and information-rich."
    )
    payload = {
        "model": settings.OPENROUTER_VISION_MODEL,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt_text},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            }
        ],
        "max_tokens": 1024,
        "temperature": 0.2,
        "reasoning": {"enabled": False},
    }

    endpoint = f"{settings.OPENROUTER_BASE_URL.rstrip('/')}/chat/completions"
    async with httpx.AsyncClient(timeout=60.0) as client:
        for attempt in range(max_retries + 1):
            try:
                resp = await client.post(
                    endpoint,
                    headers={
                        "Authorization": f"Bearer {settings.OPENROUTER_API_KEY}",
                        "Content-Type": "application/json",
                    },
                    json=payload,
                )
                if resp.status_code in (429, 502, 503, 504) and attempt < max_retries:
                    retry_after = resp.headers.get("retry-after")
                    wait_sec = float(retry_after) if retry_after else float(3 * (2**attempt))
                    logger.warning(
                        "OpenRouter VLM %d on page=%d; retrying in %.1fs (attempt %d/%d)",
                        resp.status_code,
                        page_number,
                        wait_sec,
                        attempt + 1,
                        max_retries,
                    )
                    await asyncio.sleep(wait_sec)
                    continue

                resp.raise_for_status()
                data = resp.json()
                caption = (data["choices"][0]["message"].get("content") or "").strip()
                if not caption:
                    raise RuntimeError("Empty vision response from OpenRouter")
                logger.info(
                    "Captioned image via %s on page=%d (%d chars)",
                    settings.OPENROUTER_VISION_MODEL,
                    page_number,
                    len(caption),
                )
                return caption
            except httpx.HTTPStatusError as exc:
                logger.warning("Image captioning fallback page=%d error=%s", page_number, exc)
                return f"Document figure or diagram on page {page_number}."
            except Exception as exc:
                if attempt < max_retries:
                    wait_sec = float(2 * (attempt + 1))
                    logger.warning(
                        "Image captioning retry page=%d in %.1fs error=%s",
                        page_number,
                        wait_sec,
                        exc,
                    )
                    await asyncio.sleep(wait_sec)
                    continue
                logger.warning("Image captioning fallback page=%d error=%s", page_number, exc)
                return f"Document figure or diagram on page {page_number}."

    return f"Document figure or diagram on page {page_number}."


async def caption_pdf_images(elements: list[ExtractedElement]) -> dict[str, str]:
    """Captions extracted images with bounded concurrency and pacing."""
    image_elements = [e for e in elements if e.kind == "image" and e.image_path]
    if not image_elements:
        return {}

    settings = get_settings()
    semaphore = asyncio.Semaphore(max(1, settings.MAX_CONCURRENT_IMAGE_CAPTIONS))

    async def _worker(elem: ExtractedElement) -> tuple[str, str]:
        async with semaphore:
            caption = await caption_single_image(elem.image_path, elem.page_number)
            await asyncio.sleep(0.5)
            return elem.image_hash, caption

    results = await asyncio.gather(*(_worker(e) for e in image_elements))
    return {img_hash: caption for img_hash, caption in results}
