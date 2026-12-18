from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import bcrypt
import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pymongo.errors import PyMongoError

from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.logger import get_logger
from app.models.collections import Collections

logger = get_logger("security")
bearer_scheme = HTTPBearer(auto_error=False)


def hash_password(plain_password: str) -> str:
    salt = bcrypt.gensalt(rounds=12)
    hashed = bcrypt.hashpw(plain_password.encode("utf-8"), salt)
    return hashed.decode("utf-8")


def verify_password(plain_password: str, hashed_password: str | None) -> bool:
    try:
        if not hashed_password:
            # Spend the same bcrypt work for unknown accounts.
            hash_password(plain_password)
            return False
        return bcrypt.checkpw(plain_password.encode("utf-8"), hashed_password.encode("utf-8"))
    except Exception:
        return False


def create_access_token(user_id: str, email: str, jti: str | None = None) -> str:
    settings = get_settings()
    now = datetime.now(timezone.utc)
    expire = now + timedelta(minutes=settings.JWT_EXPIRE_MINUTES)
    payload = {
        "sub": user_id,
        "email": email,
        "jti": jti or f"jti_{uuid.uuid4().hex}",
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }
    return jwt.encode(payload, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


async def create_auth_session(user_id: str, email: str) -> str:
    """Create a tracked server-side auth session and return its signed JWT."""
    settings = get_settings()
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=settings.JWT_EXPIRE_MINUTES)
    jti = f"jti_{uuid.uuid4().hex}"

    db = mongo_manager.db
    await db[Collections.AUTH_SESSIONS].insert_one(
        {
            "_id": jti,
            "user_id": user_id,
            "revoked": False,
            "created_at": now,
            "expires_at": expires_at,
        }
    )
    return create_access_token(user_id=user_id, email=email, jti=jti)


async def revoke_auth_session(jti: str) -> None:
    """Revoke a server-side auth session immediately on logout."""
    if not jti:
        return
    db = mongo_manager.db
    await db[Collections.AUTH_SESSIONS].update_one(
        {"_id": jti},
        {"$set": {"revoked": True, "revoked_at": datetime.now(timezone.utc)}},
    )


def decode_access_token(token: str) -> dict[str, Any]:
    settings = get_settings()
    try:
        return jwt.decode(
            token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM],
            options={"require": ["exp", "iat", "sub", "jti"]},
        )
    except jwt.ExpiredSignatureError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session expired. Please sign in again.",
        ) from exc
    except jwt.InvalidTokenError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication token.",
        ) from exc


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> dict[str, Any]:
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        )

    payload = decode_access_token(credentials.credentials)
    user_id = payload.get("sub")
    jti = payload.get("jti")
    if not user_id or not jti:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication session.",
        )

    try:
        db = await mongo_manager.connect()
    except PyMongoError:
        raise HTTPException(503, "Session verification unavailable. Please retry.") from None
    session_doc = await db[Collections.AUTH_SESSIONS].find_one(
        {
            "_id": jti, "user_id": user_id, "revoked": False,
            "expires_at": {"$gt": datetime.now(timezone.utc)},
        }
    )
    if not session_doc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session has expired or been signed out.",
        )

    user = await db[Collections.USERS].find_one({"_id": user_id})
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account not found.",
        )
    if not user.get("is_active", True):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This account has been deactivated.",
        )
    user["_auth_jti"] = jti
    return user
