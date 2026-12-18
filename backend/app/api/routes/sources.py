from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse

from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.rate_limit import enforce_rate_limit
from app.core.security import get_current_user
from app.core.vector_store import pinecone_manager
from app.models.schemas import IngestionJobOut, SourceOut
from app.services.ingestion_service import create_and_queue_pdf_ingestion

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
        content_hash=doc["content_hash"],
        detected_language=doc.get("detected_language", "en"),
        status=doc["status"],
        error_message=doc.get("error_message"),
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
async def upload_pdf(
    workspace_id: str = Form(...),
    file: UploadFile = File(...),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    await enforce_rate_limit("pdf_upload", current_user["_id"], max_requests=20, window_seconds=60)
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported currently.")

    await _verify_workspace_owner(workspace_id, current_user["_id"])

    settings = get_settings()
    max_bytes = settings.MAX_UPLOAD_SIZE_MB * 1024 * 1024
    file_bytes = await file.read(max_bytes + 1)
    if not file_bytes:
        raise HTTPException(status_code=400, detail="Uploaded PDF file is empty.")
    if len(file_bytes) > max_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"PDF exceeds maximum allowed size of {settings.MAX_UPLOAD_SIZE_MB} MB.",
        )
    if not file_bytes.lstrip().startswith(b"%PDF-"):
        raise HTTPException(status_code=400, detail="Uploaded file is not a valid PDF document.")

    result = await create_and_queue_pdf_ingestion(
        workspace_id=workspace_id,
        user_id=current_user["_id"],
        filename=file.filename,
        file_bytes=file_bytes,
    )
    return {
        "duplicate": result["duplicate"],
        "source": _to_source_out(result["source"]),
        "job": _to_job_out(result["job"]) if result["job"] else None,
    }


@router.get("", response_model=list[SourceOut])
async def list_sources(
    workspace_id: str,
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[SourceOut]:
    await _verify_workspace_owner(workspace_id, current_user["_id"])
    db = mongo_manager.db
    cursor = db["sources"].find({"workspace_id": workspace_id}).sort("created_at", -1).skip(offset)
    docs = await cursor.to_list(length=limit)
    return [_to_source_out(d) for d in docs]


@router.get("/{source_id}/jobs", response_model=list[IngestionJobOut])
async def list_source_jobs(
    source_id: str,
    current_user: dict[str, Any] = Depends(get_current_user),
) -> list[IngestionJobOut]:
    db = mongo_manager.db
    source = await db["sources"].find_one({"_id": source_id, "user_id": current_user["_id"]})
    if not source:
        raise HTTPException(status_code=404, detail="Source not found.")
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
    source = await db["sources"].find_one({"_id": source_id, "user_id": current_user["_id"]})
    if not source:
        raise HTTPException(status_code=404, detail="Source not found.")

    cursor = (
        db["raw_evidence"]
        .find({"source_id": source_id, "user_id": current_user["_id"], "page_number": page_number})
        .sort("chunk_index", 1)
    )
    docs = await cursor.to_list(length=100)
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

    cursor = (
        db["raw_evidence"]
        .find(
            {
                "workspace_id": workspace_id,
                "user_id": current_user["_id"],
                "kind": "image",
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
) -> FileResponse:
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
    source = await db["sources"].find_one({**owner, "_id": source_id, "status": "indexed"})
    if not source:
        raise HTTPException(status_code=404, detail="Extracted image not found.")

    settings = get_settings()
    base_dir = Path(settings.EXTRACTED_IMAGES_DIR).resolve()
    target = (base_dir / workspace_id / source_id / filename).resolve()
    image = await db["raw_evidence"].find_one({
        **owner, "source_id": source_id, "kind": "image",
        "image_url": f"/api/v1/sources/images/{workspace_id}/{source_id}/{filename}",
    })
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
    db = mongo_manager.db
    source = await db["sources"].find_one({"_id": source_id, "user_id": current_user["_id"]})
    if not source:
        raise HTTPException(status_code=404, detail="Source not found.")

    chunk_docs = await db["document_chunks"].find(
        {"source_id": source_id, "user_id": current_user["_id"]},
        {"pinecone_vector_id": 1},
    ).to_list(length=100000)
    vector_ids = [d["pinecone_vector_id"] for d in chunk_docs if d.get("pinecone_vector_id")]

    ws = await db["workspaces"].find_one({"_id": source["workspace_id"], "user_id": current_user["_id"]})
    deleted_vectors = 0
    if ws and vector_ids:
        deleted_vectors = await pinecone_manager.delete_by_ids(
            ws["pinecone_namespace"], vector_ids
        )

    await db["document_chunks"].delete_many({"source_id": source_id, "user_id": current_user["_id"]})
    await db["raw_evidence"].delete_many({"source_id": source_id, "user_id": current_user["_id"]})
    await db["ingestion_jobs"].delete_many({"source_id": source_id, "user_id": current_user["_id"]})
    await db["sources"].delete_one({"_id": source_id, "user_id": current_user["_id"]})

    settings = get_settings()
    file_path = source.get("file_path")
    if file_path and Path(file_path).is_file():
        Path(file_path).unlink(missing_ok=True)
    ws_upload_dir = Path(settings.UPLOAD_DIR) / source["workspace_id"]
    if ws_upload_dir.is_dir():
        for leftover in ws_upload_dir.glob(f"{source_id}_*"):
            leftover.unlink(missing_ok=True)
    img_dir = Path(settings.EXTRACTED_IMAGES_DIR) / source["workspace_id"] / source_id
    if img_dir.exists():
        shutil.rmtree(img_dir, ignore_errors=True)

    return {
        "status": "deleted",
        "source_id": source_id,
        "deleted_vectors": deleted_vectors,
    }
