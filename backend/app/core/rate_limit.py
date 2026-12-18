from __future__ import annotations

import hashlib
import ipaddress
import os
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request, status
from pymongo import ReturnDocument

from app.core.database import mongo_manager
from app.models.collections import Collections


def _extract_client_ip(request: Request) -> str:
    if os.getenv("VERCEL"):
        forwarded = request.headers.get("x-vercel-forwarded-for", "").split(",")[0].strip()
        try:
            return str(ipaddress.ip_address(forwarded))
        except ValueError:
            pass
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


async def enforce_rate_limit(
    scope: str,
    identifier: str,
    max_requests: int,
    window_seconds: int = 60,
) -> str:
    """
    MongoDB-backed fixed-window rate limiter (shared across workers).
    """
    now = datetime.now(timezone.utc)
    bucket = int(now.timestamp() // window_seconds)
    digest = hashlib.sha256(identifier.encode()).hexdigest() if scope.startswith("auth_") else identifier
    key = f"{scope}:{digest}:{bucket}"
    expires_at = now + timedelta(seconds=window_seconds + 5)

    try:
        db = await mongo_manager.connect() if scope.startswith("auth_") else mongo_manager.db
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
        return key
    except HTTPException:
        raise
    except Exception:
        if scope.startswith("auth_"):
            raise HTTPException(503, "Sign-in protection unavailable. Please retry.") from None
        return ""


async def rate_limit_ip(request: Request, scope: str, max_requests: int, window_seconds: int = 60) -> str:
    return await enforce_rate_limit(scope, _extract_client_ip(request), max_requests, window_seconds)
