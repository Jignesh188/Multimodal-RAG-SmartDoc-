from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query

from app.core.database import mongo_manager
from app.core.rate_limit import enforce_rate_limit
from app.core.security import get_current_user
from app.models.schemas import (
    ChatMessageOut,
    ChatQueryRequest,
    ChatQueryResponse,
    ChatSessionCreate,
    ChatSessionOut,
    ChatSessionUpdate,
)
from app.services.rag_pipeline import execute_rag_query

router = APIRouter(prefix="/chat", tags=["Chat"])


def _to_session_out(doc: dict[str, Any]) -> ChatSessionOut:
    return ChatSessionOut(
        id=doc["_id"],
        workspace_id=doc["workspace_id"],
        user_id=doc["user_id"],
        title=doc["title"],
        response_language=doc.get("response_language", "auto"),
        created_at=doc["created_at"],
        updated_at=doc["updated_at"],
    )


def _to_message_out(doc: dict[str, Any]) -> ChatMessageOut:
    return ChatMessageOut(
        id=doc["_id"],
        session_id=doc["session_id"],
        workspace_id=doc["workspace_id"],
        role=doc["role"],
        content=doc["content"],
        retrieved_chunks=doc.get("retrieved_chunks", []),
        citations=doc.get("citations", []),
        model_used=doc.get("model_used"),
        latency_ms=doc.get("latency_ms"),
        created_at=doc["created_at"],
    )


@router.get("/sessions", response_model=list[ChatSessionOut])
async def list_sessions(
    workspace_id: str,
    limit: int = Query(default=100, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[ChatSessionOut]:
    db = mongo_manager.db
    ws = await db["workspaces"].find_one({"_id": workspace_id, "user_id": current_user["_id"]})
    if not ws:
        raise HTTPException(status_code=404, detail="Workspace not found.")

    cursor = (
        db["chat_sessions"]
        .find({"workspace_id": workspace_id, "user_id": current_user["_id"]})
        .sort("updated_at", -1)
        .skip(offset)
    )
    docs = await cursor.to_list(length=limit)
    return [_to_session_out(d) for d in docs]


@router.post("/sessions", response_model=ChatSessionOut, status_code=201)
async def create_session(
    payload: ChatSessionCreate,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> ChatSessionOut:
    db = mongo_manager.db
    ws = await db["workspaces"].find_one({"_id": payload.workspace_id, "user_id": current_user["_id"]})
    if not ws:
        raise HTTPException(status_code=404, detail="Workspace not found.")

    ses_id = f"ses_{uuid.uuid4().hex[:16]}"
    now = datetime.now(timezone.utc)
    doc = {
        "_id": ses_id,
        "workspace_id": payload.workspace_id,
        "user_id": current_user["_id"],
        "title": payload.title,
        "response_language": payload.response_language,
        "created_at": now,
        "updated_at": now,
    }
    await db["chat_sessions"].insert_one(doc)
    return _to_session_out(doc)


@router.get("/sessions/{session_id}/messages", response_model=list[ChatMessageOut])
async def get_session_messages(
    session_id: str,
    limit: int = Query(default=200, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[ChatMessageOut]:
    db = mongo_manager.db
    ses = await db["chat_sessions"].find_one({"_id": session_id, "user_id": current_user["_id"]})
    if not ses:
        raise HTTPException(status_code=404, detail="Session not found.")
    cursor = (
        db["chat_messages"]
        .find({"session_id": session_id, "user_id": current_user["_id"]})
        .sort("created_at", 1)
        .skip(offset)
    )
    docs = await cursor.to_list(length=limit)
    return [_to_message_out(d) for d in docs]


@router.patch("/sessions/{session_id}", response_model=ChatSessionOut)
async def rename_session(
    session_id: str,
    payload: ChatSessionUpdate,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> ChatSessionOut:
    db = mongo_manager.db
    now = datetime.now(timezone.utc)
    res = await db["chat_sessions"].find_one_and_update(
        {"_id": session_id, "user_id": current_user["_id"]},
        {"$set": {"title": payload.title, "updated_at": now}},
        return_document=True,
    )
    if not res:
        raise HTTPException(status_code=404, detail="Session not found.")
    return _to_session_out(res)


@router.delete("/sessions/{session_id}")
async def delete_session(
    session_id: str,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, str]:
    db = mongo_manager.db
    res = await db["chat_sessions"].delete_one(
        {"_id": session_id, "user_id": current_user["_id"]}
    )
    if res.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Session not found.")
    await db["chat_messages"].delete_many(
        {"session_id": session_id, "user_id": current_user["_id"]}
    )
    return {"status": "deleted", "session_id": session_id}


@router.post("/query", response_model=ChatQueryResponse)
async def query_rag(
    payload: ChatQueryRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> ChatQueryResponse:
    await enforce_rate_limit("chat_query", current_user["_id"], max_requests=30, window_seconds=60)
    db = mongo_manager.db
    ws = await db["workspaces"].find_one({"_id": payload.workspace_id, "user_id": current_user["_id"]})
    if not ws:
        raise HTTPException(status_code=404, detail="Workspace not found.")

    try:
        return await execute_rag_query(payload, user_id=current_user["_id"])
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
