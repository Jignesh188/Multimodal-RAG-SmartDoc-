from __future__ import annotations

import asyncio
from typing import Any, Optional

from pinecone import Pinecone, ServerlessSpec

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
        settings = get_settings()
        pc = self._get_client()
        index_name = settings.PINECONE_INDEX_NAME

        if self._index is not None:
            return self._index

        existing = [idx.name for idx in pc.list_indexes()]
        if index_name not in existing:
            target_dim = settings.PINECONE_DIMENSION or dimension
            logger.info(
                "Creating Pinecone serverless index name=%s dimension=%d cloud=%s region=%s",
                index_name,
                target_dim,
                settings.PINECONE_CLOUD,
                settings.PINECONE_REGION,
            )
            pc.create_index(
                name=index_name,
                dimension=target_dim,
                metric="cosine",
                spec=ServerlessSpec(
                    cloud=settings.PINECONE_CLOUD,
                    region=settings.PINECONE_REGION,
                ),
            )
            self._dimension = target_dim
        else:
            desc = pc.describe_index(index_name)
            self._dimension = int(desc.dimension)
            if dimension and self._dimension != dimension:
                logger.warning(
                    "Pinecone index dimension=%d differs from embedding dimension=%d",
                    self._dimension,
                    dimension,
                )

        self._index = pc.Index(index_name)
        logger.info("Connected to Pinecone index=%s dimension=%s", index_name, self._dimension)
        return self._index

    async def upsert_vectors(
        self,
        namespace: str,
        vectors: list[dict[str, Any]],
        batch_size: int = 100,
    ) -> int:
        """Upsert vectors in batches of 100 inside a thread executor to keep the event loop non-blocking."""
        if not vectors:
            return 0

        dim = len(vectors[0]["values"])
        index = await asyncio.to_thread(self.ensure_index, dim)

        total_upserted = 0
        for i in range(0, len(vectors), batch_size):
            batch = vectors[i : i + batch_size]
            await asyncio.to_thread(index.upsert, vectors=batch, namespace=namespace)
            total_upserted += len(batch)

        logger.info("Pinecone upsert complete namespace=%s count=%d", namespace, total_upserted)
        return total_upserted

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
