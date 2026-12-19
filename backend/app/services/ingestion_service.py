"""Durable PDF ranges and ordered publication, bounded to one function invocation."""
import asyncio
import hashlib
import math
import time
import uuid
from array import array
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from datetime import timedelta


import httpx
from pymongo import ReplaceOne, ReturnDocument


from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.logger import get_logger
from app.core.vector_store import pinecone_manager

from app.services.chunking import ChunkRecord, build_multimodal_chunks
from app.services.embeddings import embedding_service
from app.services.pdf_limits import BudgetWait, RetryLater
from app.services.pdf_parser import InvalidPDF, parse_pdf_multimodal
from app.services.pdf_storage import cleanup, now, schedule_cleanup, transaction
from app.services.vision_captioner import caption_single_image

logger = get_logger("pdf_workflow")
# All PyMuPDF work stays on one dedicated thread per process. No shared documents.
_parser = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pdf")
_BLOCK = 64
_vision = None


class LostLease(Exception):
    pass


def fence(source):
    return {"_id": source["_id"], "lease": source["lease"], "delete_at": {"$gt": now()}}


async def checkpoint(source, fields):
    fields = {**fields, "updated_at": now(), "attempts": 0, "retry_at": None}
    result = await mongo_manager.db.sources.update_one(fence(source), {"$set": fields})
    if not result.matched_count:
        raise LostLease()
    source.update(fields)


def parse_range(data, sid, digest, start, count):
    parsed = parse_pdf_multimodal(data, sid, start, count)
    chunks = build_multimodal_chunks(sid, digest, parsed.elements, {})
    return parsed, chunks


async def extract(source, data):
    db = mongo_manager.db
    sid = source["_id"]
    started = time.monotonic()
    start = source["next_page"]
    count = 16 if start == 0 else 512
    parsed, chunks = await asyncio.get_running_loop().run_in_executor(
        _parser, parse_range, data, sid, source["content_hash"], start, count)
    parsed_at = time.monotonic()
    seen = set(source.get("image_digests", []))
    images = {e.image_hash: e.image_data for e in parsed.elements if e.image_hash and e.image_hash not in seen}
    image_bytes = source.get("image_bytes", 0) + sum(map(len, images.values()))
    text_size = source.get("text_size", 0) + sum(len(e.content) for e in parsed.elements)
    offset = source["staged"]
    if image_bytes > 96 * 1024 * 1024 or len(seen) + len(images) > 600:
        raise InvalidPDF("Extracted images exceed 600 unique figures or 96 MiB. Split this PDF.")
    if text_size > 32_000_000 or offset + len(chunks) > 50_000:
        raise InvalidPDF("Expanded PDF content exceeds processing capacity. Split it into smaller files.")
    # Commit assets with the range so that retries and deletion remain atomic.
    assets = [ReplaceOne({"_id": sid + ":" + key}, {
        "source_id": sid, "user_id": source["user_id"], "workspace_id": source["workspace_id"],
        "delete_at": source["delete_at"], "data": value,
    }, upsert=True) for key, value in images.items()]

    # Pack short text rows and omit repeated payloads. Legacy reservations stay
    # readable while a previous deployment finishes its remaining ranges.
    rows = []
    packed = source.get("stage_format") == 2
    width = _BLOCK if packed else 1
    for i in range(0, len(chunks), width):
        values = []
        for chunk in chunks[i:i + width]:
            chunk.chunk_index += offset
            item = asdict(chunk)
            if packed and item["text_for_embedding"] == item["raw_content"]:
                del item["text_for_embedding"]
            values.append(item)
        index = offset + i
        row = {"source_id": sid, "user_id": source["user_id"], "workspace_id": source["workspace_id"],
               "index": index, "delete_at": source["delete_at"]}
        if packed:
            row["items"] = values
        else:
            row["chunk"] = values[0]
        rows.append(ReplaceOne({"_id": f"{sid}:{index}"}, row, upsert=True))
    end = parsed.next_page
    finished = end == parsed.page_count
    if finished and not offset + len(chunks):
        raise InvalidPDF("No readable content was found in this PDF.")
    fields = {"stage": "embedding" if finished else "extracting", "next_page": end,
              "staged": offset + len(chunks), "page_count": parsed.page_count,
              "progress_percent": 0 if finished else 100 * end // parsed.page_count,
              "detected_language": source.get("detected_language", parsed.detected_language),
              "image_digests": sorted(seen.union(images)), "image_bytes": image_bytes,
              "image_total": len(seen) + len(images), "text_size": text_size,
              "warnings": sorted(set(source.get("warnings", [])) | parsed.warnings),
              "updated_at": now(), "attempts": 0}

    async def publish(session):
        result = await db.sources.update_one(fence(source), {"$set": fields}, session=session)
        if not result.matched_count:
            raise LostLease()
        if assets:
            await db.pdf_images.bulk_write(assets, ordered=False, session=session)
        if rows:
            await db.pdf_stage.bulk_write(rows, ordered=False, session=session)

    await transaction(publish)
    source.update(fields)
    logger.info("pdf range %s pages=%d rows=%d parse_s=%.3f stage_s=%.3f", sid, end-start, len(chunks),
                parsed_at-started, time.monotonic()-parsed_at)


async def describe(source, digest, page):
    global _vision
    db = mongo_manager.db
    key = {"_id": source["_id"] + ":" + digest}
    cached = await db.pdf_figures.find_one(key)
    if cached:
        return cached["caption"]
    if _vision is None or _vision.is_closed:
        _vision = httpx.AsyncClient(timeout=30)
    asset = await db.pdf_images.find_one(key, {"data": 1})
    if not asset:
        raise LostLease()
    data = asset["data"]
    try:
        caption = await caption_single_image(_vision, data, page, max_retries=1)
    except BudgetWait:
        raise
    except RetryLater:
        if source.get("attempts", 0) < 3:
            raise
        # Preserve searchable text even if the optional vision provider remains throttled.
        return ""
    if caption:
        await db.pdf_figures.update_one(key, {"$set": {"caption": caption, "source_id": source["_id"],
                                         "user_id": source["user_id"], "workspace_id": source["workspace_id"],
                                         "delete_at": source["delete_at"]}}, upsert=True)
    return caption


async def read_batch(source, offset):
    size = min(32, max(1, get_settings().EMBEDDING_BATCH_SIZE))
    if source.get("attempts", 0) > 1 and source.get("retry_offset") != offset:
        size = min(16, size)
    groups = 1 if get_settings().PDF_EMBED_RPM == 1 else 2
    max_figures = min(3, get_settings().PDF_VISION_RPM or 3)
    limit = min(size * groups, source["staged"] - offset)
    start = offset - _BLOCK + 1 if source.get("stage_format") == 2 else offset
    cursor = mongo_manager.db.pdf_stage.find({"source_id": source["_id"],
        "index": {"$gte": start, "$lt": offset + limit}}).sort("index", 1)
    batch, figures = [], {}
    async for row in cursor:
        for item in row["items"] if "items" in row else [row["chunk"]]:
            if not offset <= item["chunk_index"] < offset + limit:
                continue
            if item["chunk_index"] != offset + len(batch):
                raise RuntimeError("Non-contiguous staging batch")
            item.setdefault("text_for_embedding", item["raw_content"])
            chunk = ChunkRecord(**item)
            if chunk.image_hash and get_settings().OPENROUTER_API_KEY:
                if chunk.image_hash not in figures and len(figures) == max_figures:
                    return batch, figures
                figures.setdefault(chunk.image_hash, chunk.page_number)
            batch.append(chunk)
    if not batch or len(batch) != limit:
        raise RuntimeError("Incomplete staging batch")
    return batch, figures


async def prepare(source, offset):
    batch, figures = await read_batch(source, offset)
    if figures:
        async with asyncio.TaskGroup() as tasks:
            captions = {key: tasks.create_task(describe(source, key, page)) for key, page in figures.items()}
        for chunk in batch:
            if chunk.image_hash and (caption := captions[chunk.image_hash].result()):
                chunk.raw_content = caption
                chunk.text_for_embedding = f"Image description (Page {chunk.page_number}): {caption}"
                chunk.token_estimate = max(1, len(caption) // 4)
    texts = [c.text_for_embedding for c in batch if c.text_for_embedding]
    fingerprint = hashlib.sha256(repr(texts).encode()).hexdigest()
    if source.get("retry_offset") == offset:
        saved = await mongo_manager.db.pdf_retries.find_one({"_id": source["_id"], "hash": fingerprint})
        if saved:
            return batch, [array("f", v).tolist() for v in saved["vectors"]], fingerprint
    unique = list(dict.fromkeys(texts))
    size = min(32, max(1, get_settings().EMBEDDING_BATCH_SIZE))
    if source.get("attempts", 0) > 1:
        size = min(16, size)
    values = []
    for i in range(0, len(unique), 2 * size):
        async with asyncio.TaskGroup() as tasks:
            groups = [tasks.create_task(embedding_service.embed_passages(unique[j:j+size]))
                      for j in range(i, min(i+2*size, len(unique)), size)]
        for group in groups:
            values.extend(group.result())
    if len(values) != len(unique):
        raise RuntimeError("Incomplete embedding batch")
    lookup = dict(zip(unique, values))
    return batch, [lookup[text] for text in texts], fingerprint


async def write_batch(source, batch, vectors):
    db = mongo_manager.db
    owner = {"source_id": source["_id"], "user_id": source["user_id"], "workspace_id": source["workspace_id"]}
    raw, docs, records = [], [], []
    for vector in vectors:
        if (not any(vector) or len(vector) != len(vectors[0])
                or not all(math.isfinite(v) for v in vector)):
            raise RuntimeError("Invalid embedding")
    vector_iter = iter(vectors)
    for chunk in batch:
        meta = {"parent_id": chunk.parent_id, "source_id": source["_id"], "kind": chunk.kind,
                "page_number": chunk.page_number, "chunk_index": chunk.chunk_index, "language": chunk.language}
        shared = {**owner, **meta, "created_at": now(), "extracted_links": chunk.extracted_links}
        image_id = url = None
        if chunk.image_hash:
            image_id = source["_id"] + ":" + chunk.image_hash
            url = f"/api/v1/sources/images/{source['workspace_id']}/{source['_id']}/{chunk.image_hash}.jpg"
        vector_id = "vec_" + chunk.parent_id
        raw.append(ReplaceOne({"_id": "raw_" + chunk.parent_id}, {
            **shared, "raw_content": chunk.raw_content, "source_title": source["title"],
            "image_id": image_id, "image_url": url,
        }, upsert=True))
        if not chunk.text_for_embedding:
            continue
        vector = next(vector_iter)
        docs.append(ReplaceOne({"_id": "chk_" + chunk.parent_id}, {
            **shared, "pinecone_vector_id": vector_id, "content": chunk.text_for_embedding,
            "token_count": chunk.token_estimate,
        }, upsert=True))
        records.append({"id": vector_id, "values": vector, "metadata": meta})

    async def save(session):
        result = await db.sources.update_one(fence(source), {"$set": {"updated_at": now(), "wrote_vectors": True}}, session=session)
        if not result.matched_count:
            raise LostLease()
        await db.raw_evidence.bulk_write(raw, session=session)
        if docs:
            await db.document_chunks.bulk_write(docs, session=session)

    started = time.monotonic()
    await transaction(save)
    logger.info("pdf evidence %s rows=%d seconds=%.3f", source["_id"], len(batch), time.monotonic()-started)
    if records:
        await pinecone_manager.upsert_vectors(source["namespace"], records)
        # Probe the first published range and the end of a complete source.
        last = source["stage"] == "embedding" and source.get("embedded", 0) + len(batch) == source["staged"]
        if last or not source.get("searchable"):
            if not await pinecone_manager.visible(source["namespace"], records[-1]):
                raise RuntimeError("Index visibility pending")
    return len(records)


async def publish_batch(source, prepared):
    batch, vectors, fingerprint = prepared
    offset = source.get("embedded", 0)
    end = offset + len(batch)
    try:
        written = await write_batch(source, batch, vectors)
    except LostLease:
        raise
    except Exception:
        # Store packed vectors only on failed writes, never in workflow history.
        await mongo_manager.db.pdf_retries.replace_one({"_id": source["_id"]}, {
            "user_id": source["user_id"], "workspace_id": source["workspace_id"],
            "source_id": source["_id"], "delete_at": source["delete_at"], "hash": fingerprint,
            "vectors": [array("f", vector).tobytes() for vector in vectors],
        }, upsert=True)
        await checkpoint_retry(source, offset)
        raise
    counts = {kind + "_chunk_count": source.get(kind + "_chunk_count", 0)
              + sum(c.kind == kind and bool(c.text_for_embedding) for c in batch)
              for kind in ("text", "image", "table")}
    warnings = set(source.get("warnings", []))
    if any(c.image_hash and not c.text_for_embedding for c in batch):
        warnings.add("Some figures have no description. Only extracted text and available captions are searchable.")
    fields = {**counts, "embedded": end, "chunk_count": sum(counts.values()),
              "searchable": bool(source.get("searchable") or written), "retry_offset": None,
              "published_page": batch[-1].page_number, "warnings": sorted(warnings)}
    if source["stage"] == "embedding":
        fields["progress_percent"] = 100 * end // source["staged"]
        if end == source["staged"]:
            if not fields["chunk_count"]:
                raise InvalidPDF("No readable text or image descriptions were available.")
            fields.update(status="indexed", stage="completed", completed_at=now())
    await checkpoint(source, fields)


async def checkpoint_retry(source, offset):
    await mongo_manager.db.sources.update_one(fence(source), {"$set": {"retry_offset": offset}})


async def pipeline(source, deadline):
    # At most one prepared batch ahead. Never move the durable cursor until
    # both evidence and the matching vectors have been acknowledged.
    current = await prepare(source, source.get("embedded", 0))
    for number in range(6):
        next_offset = source.get("embedded", 0) + len(current[0])
        ahead = None
        if (number < 5 and next_offset < source["staged"] and time.monotonic() < deadline
                and not any(c.image_hash for c in current[0]) and source.get("attempts", 0) <= 1):
            ahead = asyncio.create_task(prepare(source.copy(), next_offset))
        try:
            await publish_batch(source, current)
            if ahead is not None:
                current = await ahead
            elif number < 5 and next_offset < source["staged"] and time.monotonic() < deadline:
                current = await prepare(source, next_offset)
            else:
                return
        finally:
            if ahead is not None:
                if not ahead.done():
                    ahead.cancel()
                await asyncio.gather(ahead, return_exceptions=True)


async def process(source):
    started = time.monotonic()
    if source["stage"] == "extracting":
        if source["staged"] and not source.get("embedded"):
            await publish_batch(source, await prepare(source, 0))
        original = await mongo_manager.db.pdf_parts.find_one({"_id": source["_id"]}, {"data": 1})
        if not original:
            raise InvalidPDF("The original PDF is unavailable. Please upload it again.")
        data = original.pop("data")
        initial_page = source["next_page"]
        logger.info("pdf verified %s bytes=%d seconds=%.3f", source["_id"], len(data), time.monotonic()-started)
        while source["stage"] == "extracting":
            # Publish a first batch early and retain the verified PDF for subsequent ranges.
            if source["staged"] and not source.get("embedded"):
                await publish_batch(source, await prepare(source, 0))
            if source["next_page"] > initial_page and time.monotonic() - started > 80:
                return {"wait": 0}
            await extract(source, data)
        del data
        if source.get("embedded") == source["staged"]:
            if not source.get("chunk_count"):
                raise InvalidPDF("No searchable content was found.")
            await checkpoint(source, {"status": "indexed", "stage": "completed",
                                     "progress_percent": 100, "completed_at": now()})
            return {"wait": 0}
        if time.monotonic() - started > 60:
            return {"wait": 0}
    await pipeline(source, started + 70)
    return {"wait": 0}


def retry_reason(exc):
    if isinstance(exc, BaseExceptionGroup):
        return retry_reason(exc.exceptions[0])
    return exc


async def advance(sid):
    db = mongo_manager.db
    started = time.monotonic()
    source = await db.sources.find_one_and_update(
        {"_id": sid, "delete_at": {"$gt": now()},
         "status": "processing",
         "$and": [{"$or": [{"locked_until": None}, {"locked_until": {"$lte": now()}}]},
                  {"$or": [{"retry_at": None}, {"retry_at": {"$lte": now()}}]}]},
        {"$set": {"locked_until": now() + timedelta(minutes=4), "lease": uuid.uuid4().hex},
         "$inc": {"attempts": 1}}, return_document=ReturnDocument.AFTER,
    )
    if not source:
        active = await db.sources.find_one({"_id": sid, "delete_at": {"$gt": now()},
                                            "status": "processing"})
        return {"done": not active, "wait": 10}
    fields = {"attempts": 0, "retry_at": None}
    try:
        if source["attempts"] > 8:
            raise InvalidPDF("PDF processing was interrupted repeatedly. Please re-upload.")
        warmup = asyncio.create_task(pinecone_manager.warm_writer())
        try:
            result = await asyncio.wait_for(process(source), timeout=200)
        finally:
            warmup.cancel()
            await asyncio.gather(warmup, return_exceptions=True)
    except LostLease:
        return {"done": False, "wait": 10}
    except Exception as exc:
        error = retry_reason(exc)
        attempts = max(1, source.get("attempts", 1))
        logger.warning("pdf %s stage=%s attempt=%d failure=%s", sid, source["stage"] if "stage" in source
                       else "upload", attempts, type(error).__name__)
        delay = min(300, 3 * 2 ** (attempts - 1))
        if isinstance(error, RetryLater):
            delay = min(3600, error.seconds)
        if isinstance(error, BudgetWait):
            attempts = max(0, attempts - 1)
        fields = {"attempts": attempts, "retry_at": now() + timedelta(seconds=delay)}
        result = {"wait": delay, "reason": "provider"}
        if isinstance(error, InvalidPDF) or attempts >= 8:
            message = str(error) if isinstance(error, InvalidPDF) else "Processing failed after retries. Please try again."
            fields.update(status="failed", stage="failed", searchable=False, error_message=message, completed_at=now())

    async def commit(session):
        saved = await db.sources.update_one(
            fence(source), {"$set": {**fields, "updated_at": now()},
                            "$unset": {"locked_until": "", "lease": ""}}, session=session)
        if saved.matched_count and fields.get("status") == "failed":
            current = await db.sources.find_one({"_id": sid}, session=session)
            await schedule_cleanup(current, session)
        return saved.matched_count

    if not await transaction(commit):
        if not await db.sources.find_one({"_id": sid}):
            await schedule_cleanup({**source, "wrote_vectors": True})
        return {"done": False, "wait": 10}
    failed = fields.get("status") == "failed"
    done = failed or source["status"] == "indexed"
    if failed:
        await cleanup(sid)
    elif done:
        await asyncio.gather(*(col.delete_many({"source_id": sid}) for col in
                               (db.pdf_stage, db.pdf_figures, db.pdf_retries)))
    logger.info("pdf checkpoint %s stage=%s offset=%d seconds=%.3f", sid, source.get("stage", "upload"),
                source.get("embedded", 0), time.monotonic()-started)
    return {"done": done, **result}


async def preview_page(data, page_number):
    def render_page():
        import pymupdf
        from app.services.pdf_parser import render
        with pymupdf.open(stream=data, filetype="pdf") as pdf:
            page = pdf[page_number - 1]
            return render(page, page.rect)

    return await asyncio.get_running_loop().run_in_executor(_parser, render_page)
