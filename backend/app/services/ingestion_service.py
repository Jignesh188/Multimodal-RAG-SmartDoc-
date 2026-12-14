from __future__ import annotations

import asyncio
import hashlib
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.logger import get_logger
from app.core.vector_store import pinecone_manager
from app.models.collections import Collections
from app.services.chunking import build_multimodal_chunks
from app.services.embeddings import embedding_service
from app.services.pdf_parser import parse_pdf_multimodal
from app.services.vision_captioner import caption_pdf_images

logger = get_logger("ingestion_service")

_ingestion_semaphore: asyncio.Semaphore | None = None
_background_tasks: set[asyncio.Task[Any]] = set()


def _get_semaphore() -> asyncio.Semaphore:
    global _ingestion_semaphore
    if _ingestion_semaphore is None:
        settings = get_settings()
        _ingestion_semaphore = asyncio.Semaphore(max(1, settings.MAX_CONCURRENT_INGESTIONS))
    return _ingestion_semaphore


def compute_sha256(file_bytes: bytes) -> str:
    return hashlib.sha256(file_bytes).hexdigest()


async def _update_job(
    job_id: str,
    stage: str,
    progress: int,
    message: str,
    error_details: str | None = None,
) -> None:
    db = mongo_manager.db
    now = datetime.now(timezone.utc)
    update_doc: dict[str, Any] = {
        "stage": stage,
        "progress_percent": progress,
        "message": message,
    }
    if error_details is not None:
        update_doc["error_details"] = error_details
    if stage in ("completed", "failed"):
        update_doc["completed_at"] = now

    await db["ingestion_jobs"].update_one({"_id": job_id}, {"$set": update_doc})
    logger.info("Job %s | stage=%s | progress=%d%% | %s", job_id, stage, progress, message)


async def create_and_queue_pdf_ingestion(
    workspace_id: str,
    user_id: str,
    filename: str,
    file_bytes: bytes,
) -> dict[str, Any]:
    """
    Validates, deduplicates via SHA-256, persists initial source & job records,
    and schedules background multimodal PDF ingestion.
    """
    db = mongo_manager.db
    content_hash = compute_sha256(file_bytes)

    existing = await db["sources"].find_one(
        {"workspace_id": workspace_id, "content_hash": content_hash}
    )
    if existing:
        if existing.get("status") == "failed":
            old_id = existing["_id"]
            await db[Collections.DOCUMENT_CHUNKS].delete_many({"source_id": old_id})
            await db[Collections.RAW_EVIDENCE].delete_many({"source_id": old_id})
            await db[Collections.INGESTION_JOBS].delete_many({"source_id": old_id})
            await db[Collections.SOURCES].delete_one({"_id": old_id})
            logger.info("Cleared previous failed source_id=%s for retry", old_id)
        else:
            logger.info(
                "Duplicate PDF detected workspace_id=%s filename=%s source_id=%s",
                workspace_id,
                filename,
                existing["_id"],
            )
            return {"duplicate": True, "source": existing, "job": None}

    settings = get_settings()
    source_id = f"src_{uuid.uuid4().hex[:16]}"
    job_id = f"job_{uuid.uuid4().hex[:16]}"
    now = datetime.now(timezone.utc)

    upload_dir = Path(settings.UPLOAD_DIR) / workspace_id
    upload_dir.mkdir(parents=True, exist_ok=True)
    safe_name = Path(filename).name
    pdf_path = upload_dir / f"{source_id}_{safe_name}"
    await asyncio.to_thread(pdf_path.write_bytes, file_bytes)
    logger.info("Saved uploaded PDF locally at %s (%d bytes)", pdf_path, len(file_bytes))

    source_doc = {
        "_id": source_id,
        "workspace_id": workspace_id,
        "user_id": user_id,
        "source_type": "pdf",
        "title": safe_name,
        "original_filename": safe_name,
        "file_path": str(pdf_path),
        "file_size_bytes": len(file_bytes),
        "page_count": 0,
        "content_hash": content_hash,
        "detected_language": "en",
        "status": "pending",
        "error_message": None,
        "chunk_count": 0,
        "text_chunk_count": 0,
        "table_chunk_count": 0,
        "image_chunk_count": 0,
        "created_at": now,
        "updated_at": now,
    }
    job_doc = {
        "_id": job_id,
        "source_id": source_id,
        "workspace_id": workspace_id,
        "user_id": user_id,
        "stage": "queued",
        "progress_percent": 5,
        "message": "PDF queued for multimodal processing",
        "error_details": None,
        "started_at": now,
        "completed_at": None,
    }

    await db[Collections.SOURCES].insert_one(source_doc)
    await db[Collections.INGESTION_JOBS].insert_one(job_doc)

    task = asyncio.create_task(
        _run_pdf_ingestion_pipeline(
            source_id=source_id,
            job_id=job_id,
            workspace_id=workspace_id,
            user_id=user_id,
            pdf_path=pdf_path,
            content_hash=content_hash,
            title=safe_name,
        )
    )
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)

    return {"duplicate": False, "source": source_doc, "job": job_doc}


async def _run_pdf_ingestion_pipeline(
    source_id: str,
    job_id: str,
    workspace_id: str,
    user_id: str,
    pdf_path: Path,
    content_hash: str,
    title: str,
) -> None:
    semaphore = _get_semaphore()
    db = mongo_manager.db
    settings = get_settings()

    try:
        async with semaphore:
            await db["sources"].update_one(
                {"_id": source_id},
                {"$set": {"status": "processing", "updated_at": datetime.now(timezone.utc)}},
            )

            workspace = await db["workspaces"].find_one({"_id": workspace_id})
            if not workspace:
                raise RuntimeError(f"Workspace {workspace_id} not found")
            namespace = workspace["pinecone_namespace"]

            # Stage 1: Multimodal PDF Extraction (Text, Tables, Images)
            await _update_job(job_id, "extracting", 20, "Extracting text, tables, and images from PDF...")
            images_dir = Path(settings.EXTRACTED_IMAGES_DIR) / workspace_id / source_id
            parsed = await asyncio.to_thread(parse_pdf_multimodal, pdf_path, images_dir, source_id)

            # Stage 2: Vision Captioning for Extracted Images
            img_count = sum(1 for e in parsed.elements if e.kind == "image")
            await _update_job(
                job_id,
                "captioning_images",
                40,
                f"Generating searchable descriptions for {img_count} extracted image(s)...",
            )
            image_captions = await caption_pdf_images(parsed.elements)

            # Stage 3: Link-Aware Multilingual Chunking
            await _update_job(job_id, "chunking", 58, "Chunking text, tables, and image captions...")
            chunks = build_multimodal_chunks(
                source_id=source_id,
                content_hash=content_hash,
                elements=parsed.elements,
                image_captions=image_captions,
            )
            if not chunks:
                raise RuntimeError("No extractable text, tables, or images were found in this PDF.")

            # Stage 4: NVIDIA Nemotron Embeddings
            await _update_job(
                job_id,
                "embedding",
                75,
                f"Generating {len(chunks)} multimodal embeddings via {settings.NVIDIA_EMBED_MODEL}...",
            )
            vectors = await embedding_service.embed_passages([c.text_for_embedding for c in chunks])

            # Stage 5: Store Raw Evidence in MongoDB Atlas & Upsert Vectors in Pinecone
            await _update_job(
                job_id,
                "upserting",
                90,
                "Storing raw evidence in MongoDB Atlas & vectors in Pinecone...",
            )
            now = datetime.now(timezone.utc)
            raw_docs: list[dict[str, Any]] = []
            chunk_docs: list[dict[str, Any]] = []
            pinecone_records: list[dict[str, Any]] = []

            text_cnt = table_cnt = image_cnt = 0
            for chunk, vec in zip(chunks, vectors):
                if chunk.kind == "text":
                    text_cnt += 1
                elif chunk.kind == "table":
                    table_cnt += 1
                elif chunk.kind == "image":
                    image_cnt += 1

                vector_id = f"vec_{chunk.parent_id}"
                image_rel_url = (
                    f"/api/v1/sources/images/{workspace_id}/{source_id}/{Path(chunk.image_path).name}"
                    if chunk.image_path
                    else None
                )

                raw_docs.append(
                    {
                        "_id": f"raw_{chunk.parent_id}",
                        "parent_id": chunk.parent_id,
                        "source_id": source_id,
                        "workspace_id": workspace_id,
                        "user_id": user_id,
                        "kind": chunk.kind,
                        "source_title": title,
                        "page_number": chunk.page_number,
                        "chunk_index": chunk.chunk_index,
                        "raw_content": chunk.raw_content,
                        "image_path": chunk.image_path or None,
                        "image_url": image_rel_url,
                        "language": chunk.language,
                        "extracted_links": chunk.extracted_links,
                        "created_at": now,
                    }
                )

                chunk_docs.append(
                    {
                        "_id": f"chk_{chunk.parent_id}",
                        "parent_id": chunk.parent_id,
                        "source_id": source_id,
                        "workspace_id": workspace_id,
                        "user_id": user_id,
                        "pinecone_vector_id": vector_id,
                        "kind": chunk.kind,
                        "chunk_index": chunk.chunk_index,
                        "page_number": chunk.page_number,
                        "content": chunk.text_for_embedding,
                        "token_count": chunk.token_estimate,
                        "language": chunk.language,
                        "extracted_links": chunk.extracted_links,
                        "created_at": now,
                    }
                )

                pinecone_records.append(
                    {
                        "id": vector_id,
                        "values": vec,
                        "metadata": {
                            "parent_id": chunk.parent_id,
                            "source_id": source_id,
                            "workspace_id": workspace_id,
                            "kind": chunk.kind,
                            "source_title": title,
                            "page_number": chunk.page_number,
                            "chunk_index": chunk.chunk_index,
                            "language": chunk.language,
                            "extracted_links": chunk.extracted_links[:10],
                            "text": chunk.text_for_embedding[:1200],
                        },
                    }
                )

            # Clean any partial records from a previous interrupted attempt for this source_id
            await db[Collections.RAW_EVIDENCE].delete_many({"source_id": source_id})
            await db[Collections.DOCUMENT_CHUNKS].delete_many({"source_id": source_id})

            await db[Collections.RAW_EVIDENCE].insert_many(raw_docs, ordered=False)
            await db[Collections.DOCUMENT_CHUNKS].insert_many(chunk_docs, ordered=False)
            await pinecone_manager.upsert_vectors(namespace=namespace, vectors=pinecone_records)

            await db["sources"].update_one(
                {"_id": source_id},
                {
                    "$set": {
                        "status": "indexed",
                        "page_count": parsed.page_count,
                        "detected_language": parsed.detected_language,
                        "chunk_count": len(chunks),
                        "text_chunk_count": text_cnt,
                        "table_chunk_count": table_cnt,
                        "image_chunk_count": image_cnt,
                        "updated_at": datetime.now(timezone.utc),
                    }
                },
            )
            await _update_job(
                job_id,
                "completed",
                100,
                f"Indexed {len(chunks)} chunks ({text_cnt} text, {table_cnt} tables, {image_cnt} images).",
            )
    except Exception as exc:
        logger.exception("Ingestion failed source_id=%s", source_id)
        await db["sources"].update_one(
            {"_id": source_id},
            {
                "$set": {
                    "status": "failed",
                    "error_message": str(exc),
                    "updated_at": datetime.now(timezone.utc),
                }
            },
        )
        await _update_job(job_id, "failed", 100, "Ingestion failed", error_details=str(exc))
