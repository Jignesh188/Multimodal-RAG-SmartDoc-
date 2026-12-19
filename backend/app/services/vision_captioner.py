from __future__ import annotations

import asyncio
import base64
from io import BytesIO

import httpx
from PIL import Image

from app.core.config import get_settings
from app.services.pdf_limits import reserve_calls, RetryLater
from app.core.logger import get_logger

logger = get_logger("vision_captioner")


def image_to_data_url(image: bytes, max_edge: int = 1280) -> str:
    """Resizes image and encodes as base64 JPEG data URL for OpenRouter VLM calls."""
    with Image.open(BytesIO(image)) as img:
        img = img.convert("RGB")
        img.thumbnail((max_edge, max_edge))
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=85, optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
    return f"data:image/jpeg;base64,{b64}"


async def caption_single_image(client: httpx.AsyncClient, image: bytes, page_number: int, max_retries: int = 3) -> str:
    """Generates a searchable, evidence-focused description via OpenRouter Vision."""
    settings = get_settings()
    if not settings.OPENROUTER_API_KEY:
        return ""

    data_url = await asyncio.to_thread(image_to_data_url, image)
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
    for attempt in range(max_retries + 1):
        await reserve_calls("vision", settings.PDF_VISION_RPM)
        try:
            resp = await client.post(
                endpoint,
                headers={
                    "Authorization": f"Bearer {settings.OPENROUTER_API_KEY}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
            if resp.status_code == 429:
                header = resp.headers.get("retry-after", "")
                raise RetryLater(int(header) if header.isdigit() else 60)
            if resp.status_code in (502, 503, 504) and attempt < max_retries:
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
                await asyncio.sleep(min(60, max(0, wait_sec)))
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
        except RetryLater:
            raise
        except httpx.HTTPStatusError as exc:
            logger.warning("Image captioning fallback page=%d error=%s", page_number, type(exc).__name__)
            return ""
        except Exception as exc:
            if attempt < max_retries:
                wait_sec = float(2 * (attempt + 1))
                logger.warning(
                    "Image captioning retry page=%d in %.1fs error=%s",
                    page_number,
                    wait_sec,
                    exc,
                )
                await asyncio.sleep(min(60, max(0, wait_sec)))
                continue
            logger.warning("Image captioning fallback page=%d error=%s", page_number, type(exc).__name__)
            return ""
    return ""
