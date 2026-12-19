from __future__ import annotations

import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query

from app.core.config import get_settings
from app.services.pdf_storage import detach_workspace_pdfs, unexpired
from app.core.database import mongo_manager
from app.core.security import get_current_user
from app.core.vector_store import pinecone_manager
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
async def list_workspaces(
    limit: int = Query(default=100, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[WorkspaceOut]:
    db = mongo_manager.db
    cursor = db["workspaces"].find({"user_id": current_user["_id"]}).sort("created_at", 1).skip(offset)
    docs = await cursor.to_list(length=limit)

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

    ws_ids = [doc["_id"] for doc in docs]
    counts_by_ws: dict[str, int] = {}
    if ws_ids:
        agg = db["sources"].aggregate([
            {"$match": {"workspace_id": {"$in": ws_ids}, "user_id": current_user["_id"], **unexpired()}},
            {"$group": {"_id": "$workspace_id", "count": {"$sum": 1}}},
        ])
        async for row in agg:
            counts_by_ws[row["_id"]] = int(row["count"])

    return [
        _to_workspace_out(doc, source_count=counts_by_ws.get(doc["_id"], 0))
        for doc in docs
    ]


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
    ws = await db["workspaces"].find_one({"_id": workspace_id, "user_id": current_user["_id"]})
    if not ws:
        raise HTTPException(status_code=404, detail="Workspace not found.")

    await pinecone_manager.delete_namespace(ws["pinecone_namespace"])

    await detach_workspace_pdfs(current_user["_id"], workspace_id)
    await db.pdf_parts.delete_many({"workspace_id": workspace_id})
    await db.pdf_images.delete_many({"workspace_id": workspace_id})
    await db["document_chunks"].delete_many({"workspace_id": workspace_id})
    await db["raw_evidence"].delete_many({"workspace_id": workspace_id})
    await db["ingestion_jobs"].delete_many({"workspace_id": workspace_id})
    await db["chat_sessions"].delete_many({"workspace_id": workspace_id})
    await db["chat_messages"].delete_many({"workspace_id": workspace_id})

    settings = get_settings()
    for base_dir in (settings.UPLOAD_DIR, settings.EXTRACTED_IMAGES_DIR):
        ws_dir = Path(base_dir) / workspace_id
        if ws_dir.exists():
            shutil.rmtree(ws_dir, ignore_errors=True)

    return {"status": "deleted", "workspace_id": workspace_id}
