from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request, status
from pymongo import ReturnDocument

from app.core.database import mongo_manager
from app.models.collections import Collections


def _extract_client_ip(request: Request) -> str:
    # Prefer direct socket IP; avoid trusting spoofable first X-Forwarded-For entry
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


async def enforce_rate_limit(
    scope: str,
    identifier: str,
    max_requests: int,
    window_seconds: int = 60,
) -> None:
    """
    MongoDB-backed fixed-window rate limiter (shared across workers).
    """
    now = datetime.now(timezone.utc)
    bucket = int(now.timestamp() // window_seconds)
    key = f"{scope}:{identifier}:{bucket}"
    expires_at = now + timedelta(seconds=window_seconds + 5)

    try:
        db = mongo_manager.db
        doc = await db[Collections.RATE_LIMITS].find_one_and_update(
            {"_id": key},
            {
                "$inc": {"count": 1},
                "$setOnInsert": {"expires_at": expires_at, "created_at": now},
            },
            upsert=True,
            return_document=ReturnDocument.AFTER,
        )
        if doc and int(doc.get("count", 0)) > max_requests:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many requests. Please wait a moment and try again.",
            )
    except HTTPException:
        raise
    except Exception:
        # Fail open only if rate-limit storage is unavailable
        return


async def rate_limit_ip(request: Request, scope: str, max_requests: int, window_seconds: int = 60) -> None:
    await enforce_rate_limit(scope, _extract_client_ip(request), max_requests, window_seconds)
