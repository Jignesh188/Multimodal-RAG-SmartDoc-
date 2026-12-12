from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from app.core.database import mongo_manager
from app.core.security import get_current_user
from app.models.schemas import WorkspaceCreate, WorkspaceOut

router = APIRouter(prefix="/workspaces", tags=["Workspaces"])


def _to_workspace_out(doc: dict, source_count: int = 0) -> WorkspaceOut:
    return WorkspaceOut(
        id=doc["_id"],
        user_id=doc["user_id"],
        name=doc["name"],
        description=doc.get("description", ""),
        pinecone_namespace=doc["pinecone_namespace"],
        source_count=source_count,
        created_at=doc["created_at"],
        updated_at=doc["updated_at"],
    )


@router.get("", response_model=list[WorkspaceOut])
async def list_workspaces(current_user: dict[str, Any] = Depends(get_current_user)) -> list[WorkspaceOut]:
    db = mongo_manager.db
    cursor = db["workspaces"].find({"user_id": current_user["_id"]}).sort("created_at", 1)
    docs = await cursor.to_list(length=100)

    # Auto-create a workspace if an older user account has none
    if not docs:
        now = datetime.now(timezone.utc)
        ws_id = f"ws_{uuid.uuid4().hex[:12]}"
        new_ws = {
            "_id": ws_id,
            "user_id": current_user["_id"],
            "name": "My Workspace",
            "description": "Personal multimodal PDF knowledge base",
            "pinecone_namespace": ws_id,
            "created_at": now,
            "updated_at": now,
        }
        await db["workspaces"].insert_one(new_ws)
        docs = [new_ws]

    results: list[WorkspaceOut] = []
    for doc in docs:
        cnt = await db["sources"].count_documents({"workspace_id": doc["_id"]})
        results.append(_to_workspace_out(doc, source_count=cnt))
    return results


@router.post("", response_model=WorkspaceOut, status_code=201)
async def create_workspace(
    payload: WorkspaceCreate,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> WorkspaceOut:
    db = mongo_manager.db
    ws_id = f"ws_{uuid.uuid4().hex[:12]}"
    now = datetime.now(timezone.utc)
    doc = {
        "_id": ws_id,
        "user_id": current_user["_id"],
        "name": payload.name.strip(),
        "description": payload.description.strip(),
        "pinecone_namespace": ws_id,
        "created_at": now,
        "updated_at": now,
    }
    await db["workspaces"].insert_one(doc)
    return _to_workspace_out(doc, source_count=0)


@router.delete("/{workspace_id}")
async def delete_workspace(
    workspace_id: str,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, str]:
    db = mongo_manager.db
    res = await db["workspaces"].delete_one({"_id": workspace_id, "user_id": current_user["_id"]})
    if res.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Workspace not found.")
    await db["sources"].delete_many({"workspace_id": workspace_id})
    await db["document_chunks"].delete_many({"workspace_id": workspace_id})
    await db["raw_evidence"].delete_many({"workspace_id": workspace_id})
    await db["ingestion_jobs"].delete_many({"workspace_id": workspace_id})
    await db["chat_sessions"].delete_many({"workspace_id": workspace_id})
    await db["chat_messages"].delete_many({"workspace_id": workspace_id})
    return {"status": "deleted", "workspace_id": workspace_id}
