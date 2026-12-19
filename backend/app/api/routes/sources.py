from __future__ import annotations

import secrets
from datetime import timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse

from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.rate_limit import enforce_rate_limit
from app.core.security import get_current_user
from app.models.schemas import IngestionJobOut, SourceOut
from app.services import pdf_storage as storage


router = APIRouter(prefix="/sources", tags=["Sources"])


def _to_source_out(doc: dict[str, Any]) -> SourceOut:
    return SourceOut(
        id=doc["_id"],
        workspace_id=doc["workspace_id"],
        user_id=doc["user_id"],
        source_type="pdf",
        title=doc["title"],
        original_filename=doc["original_filename"],
        file_size_bytes=doc["file_size_bytes"],
        page_count=doc.get("page_count", 0),
        pages_read=doc.get("next_page", 0),
        chunks_processed=doc.get("embedded", 0),
        chunks_total=doc.get("staged", 0),
        searchable=doc.get("searchable", doc["status"] == "indexed"),
        published_page=doc.get("published_page", 0),
        retry_at=doc["retry_at"].replace(tzinfo=timezone.utc) if doc.get("retry_at") else None,
        content_hash=doc["content_hash"],
        detected_language=doc.get("detected_language", "en"),
        status=doc["status"],
        stage=doc.get("stage"),
        delete_at=doc["delete_at"].replace(tzinfo=timezone.utc) if doc.get("delete_at") else None,
        progress_percent=doc.get("progress_percent", 0),
        error_message=doc.get("error_message"),
        warnings=doc.get("warnings", []),
        chunk_count=doc.get("chunk_count", 0),
        text_chunk_count=doc.get("text_chunk_count", 0),
        table_chunk_count=doc.get("table_chunk_count", 0),
        image_chunk_count=doc.get("image_chunk_count", 0),
        created_at=doc["created_at"],
        updated_at=doc["updated_at"],
    )


def _to_job_out(doc: dict[str, Any]) -> IngestionJobOut:
    return IngestionJobOut(
        id=doc["_id"],
        source_id=doc["source_id"],
        workspace_id=doc["workspace_id"],
        stage=doc["stage"],
        progress_percent=doc["progress_percent"],
        message=doc.get("message", ""),
        error_details=doc.get("error_details"),
        started_at=doc["started_at"],
        completed_at=doc.get("completed_at"),
    )


async def _verify_workspace_owner(workspace_id: str, user_id: str) -> dict[str, Any]:
    db = mongo_manager.db
    ws = await db["workspaces"].find_one({"_id": workspace_id, "user_id": user_id})
    if not ws:
        raise HTTPException(status_code=404, detail="Workspace not found.")
    return ws


@router.post("/upload")
async def upload(request: Request, workspace_id: str = Query(min_length=1, max_length=64),
                 filename: str = Query(min_length=5, max_length=255), current_user=Depends(get_current_user)):
    uid = current_user["_id"]
    await enforce_rate_limit("pdf_upload", uid, max_requests=20, window_seconds=60)
    if request.headers.get("content-type", "").split(";")[0] != "application/pdf":
        raise HTTPException(415, "Only PDF files are accepted.")
    data = bytearray()
    async for part in request.stream():
        if len(data) + len(part) > storage.MAX_PDF_BYTES:
            raise HTTPException(413, "Choose a PDF up to 4.5 MB.")
        data.extend(part)
    source, duplicate = await storage.reserve(workspace_id, filename, bytes(data), uid)
    return {"source": _to_source_out(source), "duplicate": duplicate}


@router.get("/{source_id}/pages/{page}/preview")
async def preview(source_id: str, page: int, current_user=Depends(get_current_user)):
    from app.services.ingestion_service import preview_page
    owner = {"user_id": current_user["_id"], "_id": source_id}
    source = await mongo_manager.db.sources.find_one({**owner, **storage.unexpired()})
    if not source or page < 1 or page > source.get("page_count", 0):
        raise HTTPException(404, "Page unavailable.")
    original = await mongo_manager.db.pdf_parts.find_one({**owner, **storage.unexpired()}, {"data": 1})
    if not original:
        raise HTTPException(404, "Original unavailable.")
    return Response(await preview_page(original["data"], page), media_type="image/jpeg",
                    headers={"Cache-Control": "private, no-store"})


def verify_internal(request: Request):
    secret = get_settings().CRON_SECRET
    if not secret or not secrets.compare_digest(request.headers.get("authorization", "").encode(),
                                                ("Bearer " + secret).encode()):
        raise HTTPException(401, "Unauthorized")


@router.post("/internal/{source_id}/advance", dependencies=[Depends(verify_internal)])
async def workflow_advance(source_id: str):
    from app.services.ingestion_service import advance
    await mongo_manager.connect()
    return await advance(source_id)


@router.post("/internal/{source_id}/expiry", dependencies=[Depends(verify_internal)])
async def workflow_expiry(source_id: str):
    await mongo_manager.connect()
    wait = await storage.expire(source_id)
    if wait:
        active = await mongo_manager.db.sources.find_one(
            {"_id": source_id, "status": "processing"}, {"updated_at": 1, "recovering": 1})
        if active:
            if active.get("recovering") or active["updated_at"].replace(tzinfo=timezone.utc) < storage.now() - storage.STALL:
                await mongo_manager.db.sources.update_one({"_id": source_id}, {"$set": {"recovering": True}})
                return {"wait": wait, "recover": True}
            wait = min(wait, 300)
    return {"wait": wait}


@router.get("/maintenance", dependencies=[Depends(verify_internal)])
async def maintenance():
    await mongo_manager.connect()
    await storage.sweep()
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/overview")
async def overview(workspace_id: str, offset: int = Query(default=0, ge=0),
                   version: str = Query(default="", max_length=120), current_user=Depends(get_current_user)):
    uid = current_user["_id"]
    await _verify_workspace_owner(workspace_id, uid)
    query = {"workspace_id": workspace_id, "user_id": uid, **storage.unexpired()}
    db = mongo_manager.db
    # A single account summary covers quota and changes in other workspaces.
    summary = await db.sources.aggregate([
        {"$match": {"user_id": uid, **storage.unexpired()}},
        {"$group": {"_id": None, "latest": {"$max": "$updated_at"}, "count": {"$sum": 1},
                    "used": {"$sum": {"$cond": [{"$eq": ["$status", "failed"]}, 0, "$file_size_bytes"]}}}},
    ]).to_list(1)
    row = summary[0] if summary else {"used": 0, "latest": None, "count": 0}
    current = f'{workspace_id}.{row["latest"]}.{row["count"]}.{row["used"]}'
    if not offset and current == version:
        return Response(status_code=204, headers={"Cache-Control": "private, no-store"})
    docs = await db.sources.find(query, {"image_digests": 0}).sort(
        [("created_at", -1), ("_id", -1)]).skip(offset).to_list(201)
    return {"sources": [_to_source_out(d) for d in docs[:200]], "more": len(docs) > 200,
            "version": current, "used_bytes": row["used"], "limit_bytes": storage.limit_bytes()}


@router.get("", response_model=list[SourceOut])
async def list_sources(
    workspace_id: str,
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[SourceOut]:
    await _verify_workspace_owner(workspace_id, current_user["_id"])
    db = mongo_manager.db
    cursor = db["sources"].find({"workspace_id": workspace_id, "user_id": current_user["_id"], **storage.unexpired()}).sort("created_at", -1).skip(offset)
    docs = await cursor.to_list(length=limit)
    return [_to_source_out(d) for d in docs]


@router.get("/{source_id}/jobs", response_model=list[IngestionJobOut])
async def list_source_jobs(
    source_id: str,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[IngestionJobOut]:
    db = mongo_manager.db
    source = await db["sources"].find_one({"_id": source_id, "user_id": current_user["_id"], **storage.unexpired()})
    if not source:
        raise HTTPException(status_code=404, detail="Source not found.")
    if source.get("stage"):
        return [IngestionJobOut(
            id=source_id, source_id=source_id, workspace_id=source["workspace_id"],
            stage=source["stage"], progress_percent=source["progress_percent"],
            started_at=source["created_at"], completed_at=source.get("completed_at"),
            error_details=source.get("error_message"),
        )]
    cursor = db["ingestion_jobs"].find({"source_id": source_id}).sort("started_at", -1)
    docs = await cursor.to_list(length=20)
    return [_to_job_out(d) for d in docs]


@router.get("/{source_id}/pages/{page_number}/evidence")
async def get_page_evidence(
    source_id: str,
    page_number: int,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[dict[str, Any]]:
    """Return all extracted text, table, and image elements for a specific PDF page in order."""
    if page_number < 1:
        raise HTTPException(status_code=400, detail="Page number must be >= 1.")
    db = mongo_manager.db
    source = await db["sources"].find_one({"_id": source_id, "user_id": current_user["_id"], **storage.unexpired()})
    if not source or not storage.is_searchable(source):
        raise HTTPException(status_code=404, detail="Source not found.")

    cursor = (
        db["raw_evidence"]
        .find({"source_id": source_id, "user_id": current_user["_id"], "page_number": page_number,
               **storage.visible_rows(source)})
        .sort("chunk_index", 1)
    )
    docs = await cursor.to_list(length=None)
    return [
        {
            "parent_id": d["parent_id"],
            "source_id": d["source_id"],
            "source_title": d.get("source_title", source["title"]),
            "kind": d["kind"],
            "page_number": d.get("page_number"),
            "chunk_index": d.get("chunk_index", 0),
            "raw_content": d.get("raw_content", ""),
            "image_url": d.get("image_url"),
            "language": d.get("language", "en"),
            "extracted_links": d.get("extracted_links", []),
        }
        for d in docs
    ]


@router.get("/images/gallery")
async def get_extracted_images_gallery(
    workspace_id: str = Query(..., min_length=1, max_length=64),
    limit: int = Query(default=200, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[dict[str, Any]]:
    """Return all extracted PDF images for a workspace, grouped by document and ordered by page."""
    await _verify_workspace_owner(workspace_id, current_user["_id"])
    db = mongo_manager.db

    indexed = await db.sources.distinct("_id", {
        "workspace_id": workspace_id, "user_id": current_user["_id"], "status": "indexed", **storage.unexpired()
    })
    cursor = (
        db["raw_evidence"]
        .find(
            {
                "workspace_id": workspace_id,
                "user_id": current_user["_id"],
                "kind": "image",
                "source_id": {"$in": indexed},
                "image_url": {"$ne": None},
            }
        )
        .sort([("source_title", 1), ("page_number", 1), ("chunk_index", 1)])
        .skip(offset)
    )
    docs = await cursor.to_list(length=limit)

    grouped: dict[str, dict[str, Any]] = {}
    for d in docs:
        sid = d["source_id"]
        if sid not in grouped:
            grouped[sid] = {
                "source_id": sid,
                "source_title": d.get("source_title", "PDF Document"),
                "images": [],
            }
        grouped[sid]["images"].append(
            {
                "parent_id": d["parent_id"],
                "source_id": sid,
                "source_title": d.get("source_title", "PDF Document"),
                "page_number": d.get("page_number"),
                "chunk_index": d.get("chunk_index", 0),
                "image_url": d["image_url"],
                "caption": d.get("raw_content", ""),
            }
        )

    return list(grouped.values())


@router.get("/images/{workspace_id}/{source_id}/{filename}")
async def serve_extracted_image(
    workspace_id: str,
    source_id: str,
    filename: str,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> Response:
    if (
        not workspace_id
        or not source_id
        or not filename
        or Path(workspace_id).name != workspace_id
        or Path(source_id).name != source_id
        or Path(filename).name != filename
    ):
        raise HTTPException(status_code=404, detail="Extracted image not found.")

    await _verify_workspace_owner(workspace_id, current_user["_id"])

    db = mongo_manager.db
    owner = {"workspace_id": workspace_id, "user_id": current_user["_id"]}
    source = await db["sources"].find_one({**owner, "_id": source_id, **storage.unexpired()})
    if not source or not storage.is_searchable(source):
        raise HTTPException(status_code=404, detail="Extracted image not found.")

    image = await db["raw_evidence"].find_one({
        **owner, "source_id": source_id, "kind": "image", **storage.visible_rows(source),
        "image_url": f"/api/v1/sources/images/{workspace_id}/{source_id}/{filename}",
    })
    if image and image.get("image_id"):
        asset = await db.pdf_images.find_one({**owner, "source_id": source_id, "_id": image["image_id"]})
        if not asset:
            raise HTTPException(404, "Extracted image not found.")
        return Response(asset["data"], media_type="image/jpeg", headers={"Cache-Control": "private, no-store"})

    # Read-only compatibility with pre-migration images.
    base_dir = Path(get_settings().EXTRACTED_IMAGES_DIR).resolve()
    target = (base_dir / workspace_id / source_id / filename).resolve()
    if (
        not image
        or not image.get("image_path")
        or Path(image["image_path"]).resolve() != target
        or not target.is_relative_to(base_dir)
        or not target.is_file()
    ):
        raise HTTPException(status_code=404, detail="Extracted image not found.")
    return FileResponse(path=str(target), media_type="image/jpeg", headers={"Cache-Control": "private, no-store"})


@router.delete("/{source_id}")
async def delete_source(
    source_id: str,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    await storage.remove_source(source_id, current_user["_id"])
    return {"status": "deleted", "source_id": source_id, "cleanup": "queued"}
