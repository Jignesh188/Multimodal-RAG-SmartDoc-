from __future__ import annotations

import asyncio
import json
import threading
import time
from typing import Any, Optional

from pinecone import Pinecone, ServerlessSpec, NotFoundException

from app.core.config import get_settings
from app.core.logger import get_logger

logger = get_logger("vector_store")


class PineconeManager:
    """
    Production Pinecone Serverless manager with workspace namespace isolation,
    auto-dimension detection, and batched async-safe upserts.
    """

    def __init__(self) -> None:
        self._pc: Optional[Pinecone] = None
        self._index: Any = None
        self._writer: Any = None
        self._init_lock = threading.RLock()
        self._dimension: Optional[int] = None

    def _get_client(self) -> Pinecone:
        if self._pc is None:
            settings = get_settings()
            if not settings.PINECONE_API_KEY:
                raise RuntimeError("PINECONE_API_KEY is not configured in backend/.env")
            self._pc = Pinecone(api_key=settings.PINECONE_API_KEY)
        return self._pc

    def ensure_index(self, dimension: int) -> Any:
        """Create or connect to the Pinecone Serverless index with the exact embedding dimension."""
        with self._init_lock:
            if self._index is None:
                settings = get_settings()
                pc = self._get_client()
                name = settings.PINECONE_INDEX_NAME
                try:
                    desc = pc.describe_index(name)
                except NotFoundException:
                    if not dimension:
                        raise  # Only create after observing a real embedding.
                    pc.create_index(name=name, dimension=settings.PINECONE_DIMENSION or dimension,
                                    metric="cosine", spec=ServerlessSpec(cloud=settings.PINECONE_CLOUD,
                                                                         region=settings.PINECONE_REGION))
                    desc = pc.describe_index(name)
                self._dimension = int(desc.dimension)
                self._host = desc.host
                self._index = pc.Index(host=self._host)
            if dimension and dimension != self._dimension:
                raise ValueError("Embedding and Pinecone dimensions differ")
            return self._index

    def _get_writer(self, dimension):
        from pinecone.grpc import PineconeGRPC

        with self._init_lock:
            self.ensure_index(dimension)
            if self._writer is None:
                client = PineconeGRPC(api_key=get_settings().PINECONE_API_KEY)
                self._writer = client.Index(host=self._host)
            return self._writer

    async def warm_writer(self):
        """Overlap cold host discovery and TLS setup with parsing and embedding."""
        if self._writer is not None or not self.is_configured():
            return
        try:
            writer = await asyncio.to_thread(self._get_writer, 0)
            await asyncio.to_thread(writer.grpc_server_on)
        except Exception as exc:
            # Best effort. The actual upsert validates dimension and handles retry.
            logger.info("PDF connection deferred (%s)", type(exc).__name__)

    async def upsert_vectors(self, namespace: str, vectors: list[dict[str, Any]], batch_size=64) -> int:
        """One binary upsert for a normal checkpoint, with headroom below 2 MB."""
        if not vectors:
            return 0
        started = time.monotonic()
        index = await asyncio.to_thread(self._get_writer, len(vectors[0]["values"]))
        batch, size = [], 0

        async def send(records):
            response = await asyncio.to_thread(index.upsert, vectors=records, namespace=namespace, timeout=25)
            if response.upserted_count != len(records):
                raise RuntimeError("Incomplete vector upsert")

        for record in vectors:
            # Protobuf packed floats, small scalar metadata and envelope allowance.
            length = len(record["values"]) * 4 + len(json.dumps(record["metadata"])) + 512
            if batch and (size + length > 1_800_000 or len(batch) >= min(1000, batch_size)):
                await send(batch)
                batch, size = [], 0
            if length > 1_800_000:
                raise ValueError("Oversized vector")
            batch.append(record)
            size += length
        if batch:
            await send(batch)
        logger.info("pdf upsert rows=%d seconds=%.3f", len(vectors), time.monotonic() - started)
        return len(vectors)

    async def visible(self, namespace, record):
        """Check query visibility using an opaque parent ID, never document text."""
        index = await asyncio.to_thread(self._get_writer, len(record["values"]))
        for delay in (0, .3, 1, 2):
            if delay:
                await asyncio.sleep(delay)
            result = await asyncio.to_thread(
                index.query, namespace=namespace, vector=record["values"], top_k=1,
                filter={"parent_id": {"$eq": record["metadata"]["parent_id"]}}, timeout=8,
            )
            if result.matches and result.matches[0].id == record["id"]:
                return True
        return False

    async def query_vectors(
        self,
        namespace: str,
        query_vector: list[float],
        top_k: int = 12,
        metadata_filter: Optional[dict[str, Any]] = None,
    ) -> list[dict[str, Any]]:
        """Query Pinecone namespace and return normalized match dictionaries."""
        index = await asyncio.to_thread(self.ensure_index, len(query_vector))
        kwargs: dict[str, Any] = {
            "namespace": namespace,
            "vector": query_vector,
            "top_k": top_k,
            "include_metadata": True,
        }
        if metadata_filter:
            kwargs["filter"] = metadata_filter

        response = await asyncio.to_thread(index.query, **kwargs)
        matches: list[dict[str, Any]] = []
        for match in getattr(response, "matches", []) or []:
            meta = dict(getattr(match, "metadata", {}) or {})
            matches.append(
                {
                    "id": match.id,
                    "score": float(match.score),
                    **meta,
                }
            )
        return matches

    async def delete_by_ids(self, namespace: str, vector_ids: list[str], batch_size: int = 1000) -> int:
        """Delete vectors by ID in batches (supported on both Pinecone Serverless and Pod indexes)."""
        if not vector_ids:
            return 0
        settings = get_settings()
        pc = self._get_client()
        existing = await asyncio.to_thread(lambda: [idx.name for idx in pc.list_indexes()])
        if settings.PINECONE_INDEX_NAME not in existing:
            return 0
        index = pc.Index(settings.PINECONE_INDEX_NAME)
        deleted = 0
        for i in range(0, len(vector_ids), batch_size):
            batch = vector_ids[i : i + batch_size]
            await asyncio.to_thread(index.delete, ids=batch, namespace=namespace)
            deleted += len(batch)
        logger.info("Deleted Pinecone vectors namespace=%s count=%d", namespace, deleted)
        return deleted

    async def delete_by_source(self, namespace: str, source_id: str) -> None:
        """Delete all vectors belonging to a specific source_id (fallback for pod indexes)."""
        settings = get_settings()
        pc = self._get_client()
        existing = await asyncio.to_thread(lambda: [idx.name for idx in pc.list_indexes()])
        if settings.PINECONE_INDEX_NAME not in existing:
            return
        index = pc.Index(settings.PINECONE_INDEX_NAME)
        await asyncio.to_thread(
            index.delete,
            filter={"source_id": {"$eq": source_id}},
            namespace=namespace,
        )
        logger.info("Deleted Pinecone vectors namespace=%s source_id=%s", namespace, source_id)

    async def delete_namespace(self, namespace: str) -> None:
        """Delete all vectors in a workspace namespace."""
        if not self.is_configured():
            return
        try:
            settings = get_settings()
            pc = self._get_client()
            existing = await asyncio.to_thread(lambda: [idx.name for idx in pc.list_indexes()])
            if settings.PINECONE_INDEX_NAME not in existing:
                return
            index = pc.Index(settings.PINECONE_INDEX_NAME)
            await asyncio.to_thread(index.delete, delete_all=True, namespace=namespace)
            logger.info("Deleted Pinecone namespace=%s", namespace)
        except Exception as exc:
            logger.warning("Pinecone namespace delete warning namespace=%s: %s", namespace, exc)

    def is_configured(self) -> bool:
        return bool(get_settings().PINECONE_API_KEY)


pinecone_manager = PineconeManager()
