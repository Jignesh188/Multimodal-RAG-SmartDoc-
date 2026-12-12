from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status

from app.core.database import mongo_manager
from app.core.logger import get_logger
from app.core.security import (
    create_access_token,
    get_current_user,
    hash_password,
    verify_password,
)
from app.models.collections import Collections
from app.models.schemas import AuthResponse, LoginRequest, RegisterRequest, UserOut

logger = get_logger("auth_route")
router = APIRouter(prefix="/auth", tags=["Authentication"])


def _to_user_out(doc: dict[str, Any]) -> UserOut:
    return UserOut(
        id=doc["_id"],
        email=doc["email"],
        full_name=doc["full_name"],
        preferred_language=doc.get("preferred_language", "auto"),
        created_at=doc["created_at"],
    )


@router.post("/register", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
async def register(payload: RegisterRequest) -> AuthResponse:
    db = mongo_manager.db
    existing = await db[Collections.USERS].find_one({"email": payload.email})
    if existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists.",
        )

    now = datetime.now(timezone.utc)
    user_id = f"usr_{uuid.uuid4().hex[:16]}"
    password_hash = hash_password(payload.password)

    user_doc = {
        "_id": user_id,
        "email": payload.email,
        "full_name": payload.full_name,
        "password_hash": password_hash,
        "role": "user",
        "is_active": True,
        "preferred_language": "auto",
        "last_login_at": now,
        "created_at": now,
        "updated_at": now,
    }
    await db[Collections.USERS].insert_one(user_doc)

    # Provision a dedicated default workspace & isolated Pinecone namespace for the user
    ws_id = f"ws_{uuid.uuid4().hex[:12]}"
    await db[Collections.WORKSPACES].insert_one(
        {
            "_id": ws_id,
            "user_id": user_id,
            "name": "My Workspace",
            "description": "Personal multimodal PDF knowledge base",
            "pinecone_namespace": ws_id,
            "is_default": True,
            "created_at": now,
            "updated_at": now,
        }
    )

    token = create_access_token(user_id=user_id, email=payload.email)
    logger.info("Registered new user user_id=%s email=%s workspace=%s", user_id, payload.email, ws_id)
    return AuthResponse(access_token=token, user=_to_user_out(user_doc))


@router.post("/login", response_model=AuthResponse)
async def login(payload: LoginRequest) -> AuthResponse:
    db = mongo_manager.db
    user = await db[Collections.USERS].find_one({"email": payload.email})
    if not user or not user.get("password_hash") or not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password.",
        )
    if not user.get("is_active", True):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This account has been deactivated.",
        )

    now = datetime.now(timezone.utc)
    await db[Collections.USERS].update_one(
        {"_id": user["_id"]},
        {"$set": {"last_login_at": now, "updated_at": now}},
    )

    token = create_access_token(user_id=user["_id"], email=user["email"])
    logger.info("User signed in user_id=%s email=%s", user["_id"], user["email"])
    return AuthResponse(access_token=token, user=_to_user_out(user))


@router.get("/me", response_model=UserOut)
async def get_me(current_user: dict[str, Any] = Depends(get_current_user)) -> UserOut:
    return _to_user_out(current_user)
