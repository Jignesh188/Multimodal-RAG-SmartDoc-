"""Source documents double as quota reservations and durable queue entries."""
import asyncio
import uuid
import hashlib
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from app.core.config import get_settings
from app.core.database import mongo_manager

MAX_PDF_BYTES = 4_500_000

RETENTION = timedelta(days=7)
STALL = timedelta(minutes=5)


def is_searchable(doc):
    return doc["status"] == "indexed" or (doc["status"] == "processing" and doc.get("searchable", False))


def visible_rows(doc):
    return {} if doc["status"] == "indexed" else {"chunk_index": {"$lt": doc.get("embedded", 0)}}


def now():
    return datetime.now(timezone.utc)


def limit_bytes():
    return min(20, get_settings().MAX_UPLOAD_SIZE_MB) * 1024 * 1024


async def transaction(callback):
    async with await mongo_manager.db.client.start_session() as session:
        return await session.with_transaction(
            callback, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority")
        )


def unexpired():
    return {"$or": [{"delete_at": {"$exists": False}}, {"delete_at": {"$gt": now()}}]}


async def usage(user_id, session=None):
    rows = await mongo_manager.db.sources.aggregate([
        {"$match": {"user_id": user_id, "status": {"$ne": "failed"}, **unexpired()}},
        {"$group": {"_id": None, "bytes": {"$sum": "$file_size_bytes"}}},
    ], session=session).to_list(1)
    return rows[0]["bytes"] if rows else 0


async def schedule_cleanup(source, session=None):
    await mongo_manager.db.pdf_cleanup.update_one(
        {"_id": source["_id"]},
        {"$set": {"namespace": source.get("namespace", source["workspace_id"]),
                  "user_id": source["user_id"], "workspace_id": source["workspace_id"],
                  "vectors": bool(source.get("wrote_vectors") or source.get("status") == "indexed"
                                  or source.get("chunk_count")),
                  "check_again": bool(source.get("lease")), "due": now()}},
        upsert=True, session=session,
    )


async def reserve(workspace_id: str, filename: str, data: bytes, user_id: str):
    db = mongo_manager.db
    name = filename.replace("\\", "/").split("/")[-1].strip()
    if not name.lower().endswith(".pdf") or not 4 < len(name) <= 255 or not name.isprintable():
        raise HTTPException(400, "Choose a PDF with a valid filename.")
    if len(data) > min(MAX_PDF_BYTES, limit_bytes()):
        raise HTTPException(413, "Choose a PDF up to 4.5 MB.")
    if not data[:1024].lstrip().startswith(b"%PDF-"):
        raise HTTPException(400, "This file has no PDF header.")
    digest = hashlib.sha256(data).hexdigest()

    async def allocate(session):
        # Serialize competing reservations across workspaces before summing.
        user = await db.users.update_one({"_id": user_id}, {"$inc": {"upload_revision": 1}}, session=session)
        ws = await db.workspaces.find_one_and_update(
            {"_id": workspace_id, "user_id": user_id},
            {"$inc": {"upload_revision": 1}}, session=session,
        )
        if not user.matched_count or not ws:
            raise HTTPException(404, "Workspace not found.")
        key = {"workspace_id": workspace_id, "user_id": user_id, "content_hash": digest}
        other = await db.sources.find_one(key, session=session)
        if other:
            expires = other.get("delete_at")
            if other["status"] not in ("failed", "uploading") and (not expires or expires.replace(tzinfo=timezone.utc) > now()):
                if other["file_size_bytes"] != len(data):
                    raise HTTPException(409, "File size does not match the existing upload.")
                return other, True
            await schedule_cleanup(other, session)
            await db.sources.delete_one({"_id": other["_id"]}, session=session)
        remaining = max(0, limit_bytes() - await usage(user_id, session))
        if len(data) > remaining:
            raise HTTPException(409, f"Not enough PDF storage. {remaining:,} bytes available across your account.")
        created = now()
        source = {
            **key, "_id": "src_" + uuid.uuid4().hex, "namespace": ws["pinecone_namespace"],
            "title": name, "original_filename": name, "file_size_bytes": len(data),
            "stage_format": 2, "status": "processing", "stage": "extracting",
            "delete_at": created + RETENTION, "next_page": 0, "staged": 0, "embedded": 0,
            "created_at": created, "updated_at": created, "attempts": 0,
        }
        await db.pdf_parts.insert_one({
            "_id": source["_id"], "source_id": source["_id"], "user_id": user_id,
            "workspace_id": workspace_id, "data": data, "delete_at": source["delete_at"],
        }, session=session)
        await db.sources.insert_one(source, session=session)
        return source, False

    return await transaction(allocate)


async def remove_source(source_id, user_id, *, expired_only=False):
    db = mongo_manager.db
    key = {"_id": source_id, "user_id": user_id}
    if expired_only:
        key["delete_at"] = {"$lte": now()}

    async def remove(session):
        source = await db.sources.find_one_and_delete(key, session=session)
        if not source:
            if expired_only:
                return False
            raise HTTPException(404, "Source not found.")
        await schedule_cleanup(source, session)
        return True

    if await transaction(remove):
        await cleanup(source_id)


async def cleanup(source_id):
    """Durable deletion receipt survives a provider outage or a function timeout."""
    from app.core.vector_store import pinecone_manager

    db = mongo_manager.db
    item = await db.pdf_cleanup.find_one({"_id": source_id})
    if not item:
        return
    key = {"source_id": source_id}
    try:
        for collection in (db.pdf_stage, db.pdf_figures, db.pdf_parts, db.pdf_images, db.document_chunks,
                           db.raw_evidence, db.ingestion_jobs):
            await collection.delete_many(key)
        await db.pdf_retries.delete_one({"_id": source_id})
        # Chat turns survive, but their evidence snapshots contain copies of PDF text.
        await db.chat_messages.update_many(
            {"user_id": item["user_id"], "workspace_id": item["workspace_id"],
             "$or": [{"retrieved_chunks.source_id": source_id}, {"citations.source_id": source_id}]},
            {"$pull": {"retrieved_chunks": key, "citations": key}},
        )
        if item.get("vectors"):
            await pinecone_manager.delete_by_source(item["namespace"], source_id)
        # A timed-out provider write can land after cancellation. Recheck
        # once after any current lease expires before dropping its receipt.
        if item.get("check_again"):
            await db.pdf_cleanup.update_one({"_id": source_id, "due": item["due"]},
                {"$unset": {"check_again": ""}, "$set": {"due": now() + STALL}})
        else:
            await db.pdf_cleanup.delete_one({"_id": source_id, "due": item["due"]})
    except Exception as exc:
        from app.core.logger import get_logger
        get_logger("pdf_cleanup").warning("Cleanup deferred for %s (%s)", source_id, type(exc).__name__)
        await db.pdf_cleanup.update_one({"_id": source_id}, {"$set": {"due": now() + timedelta(minutes=5)}})


async def expire(source_id):
    db = mongo_manager.db
    source = await db.sources.find_one({"_id": source_id})
    if source:
        deadline = source.get("delete_at")
        if not deadline:
            return 0
        seconds = (deadline.replace(tzinfo=timezone.utc) - now()).total_seconds()
        if seconds > 0:
            return int(seconds) + 1
        await remove_source(source_id, source["user_id"], expired_only=True)
    else:
        if await db.pdf_cleanup.find_one({"_id": source_id}):
            await cleanup(source_id)
    if await db.pdf_cleanup.find_one({"_id": source_id}):
        return 300
    return 0


async def sweep():
    db = mongo_manager.db
    # Give previously stored PDFs a full retention interval from first migration.
    await db.sources.update_many(
        {"source_type": {"$in": ["pdf", None]}, "delete_at": {"$exists": False}},
        {"$set": {"delete_at": now() + RETENTION}},
    )
    async def drain(cursor, operation):
        # Limit concurrent provider calls and keep memory independent of backlog.
        async with cursor:
            while batch := await cursor.to_list(4):
                await asyncio.gather(*(operation(row["_id"]) for row in batch))

    await drain(db.sources.find({"delete_at": {"$lte": now()}}, {"_id": 1}).sort("delete_at", 1), expire)
    await drain(db.pdf_cleanup.find({"due": {"$lte": now()}}, {"_id": 1}).sort("due", 1), cleanup)


async def detach_workspace_pdfs(user_id, workspace_id=None):
    """Delete workspace(s) and queue their private objects atomically with respect to reserve()."""
    db = mongo_manager.db
    owner = {"user_id": user_id}
    workspaces = {"user_id": user_id}
    if workspace_id:
        owner["workspace_id"] = workspace_id
        workspaces["_id"] = workspace_id

    async def detach(session):
        await db.workspaces.delete_many(workspaces, session=session)
        async for source in db.sources.find(owner, session=session):
            await schedule_cleanup(source, session)
        await db.sources.delete_many(owner, session=session)
        await db.pdf_stage.delete_many(owner, session=session)
        await db.pdf_figures.delete_many(owner, session=session)
        await db.pdf_retries.delete_many(owner, session=session)

    await transaction(detach)
