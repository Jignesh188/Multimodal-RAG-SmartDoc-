from __future__ import annotations

from typing import Literal

from openai import AsyncOpenAI

from app.core.config import get_settings
from app.core.logger import get_logger

logger = get_logger("embeddings")


class NvidiaEmbeddingService:
    """Async NVIDIA NIM Embedding client for `nvidia/nemotron-3.5-embed-8b`."""

    def __init__(self) -> None:
        self._client: AsyncOpenAI | None = None
        self._dimension: int | None = None

    def _get_client(self) -> AsyncOpenAI:
        if self._client is None:
            settings = get_settings()
            if not settings.NVIDIA_API_KEY:
                raise RuntimeError("NVIDIA_API_KEY is not configured in backend/.env")
            self._client = AsyncOpenAI(
                api_key=settings.NVIDIA_API_KEY,
                base_url=settings.NVIDIA_BASE_URL,
                timeout=60.0,
                max_retries=2,
            )
        return self._client

    async def _embed_batch(
        self,
        texts: list[str],
        input_type: Literal["query", "passage"],
    ) -> list[list[float]]:
        settings = get_settings()
        client = self._get_client()
        try:
            response = await client.embeddings.create(
                model=settings.NVIDIA_EMBED_MODEL,
                input=texts,
                encoding_format="float",
                extra_body={"input_type": input_type, "truncate": "END"},
            )
            vectors = [item.embedding for item in response.data]
            if vectors and not self._dimension:
                self._dimension = len(vectors[0])
            return vectors
        except Exception as exc:
            err_str = str(exc).lower()
            is_bad_request = "content safety" in err_str or "422" in err_str or "400" in err_str
            if not is_bad_request:
                raise
            logger.warning("Embedding request rejected (%s), retrying without extra_body", exc)
            try:
                response = await client.embeddings.create(
                    model=settings.NVIDIA_EMBED_MODEL,
                    input=texts,
                    encoding_format="float",
                )
                vectors = [item.embedding for item in response.data]
                if vectors and not self._dimension:
                    self._dimension = len(vectors[0])
                return vectors
            except Exception as retry_exc:
                logger.error("Retry also failed: %s", retry_exc)
                dim = self._dimension or settings.PINECONE_DIMENSION or 4096
                logger.warning("Returning zero vectors (dim=%d) for %d texts due to content safety", dim, len(texts))
                return [[0.0] * dim for _ in texts]

    async def embed_passages(self, texts: list[str]) -> list[list[float]]:
        """Embeds document chunks in configurable batches."""
        if not texts:
            return []
        settings = get_settings()
        batch_size = max(1, settings.EMBEDDING_BATCH_SIZE)
        all_vectors: list[list[float]] = []

        for i in range(0, len(texts), batch_size):
            batch = texts[i : i + batch_size]
            vectors = await self._embed_batch(batch, input_type="passage")
            all_vectors.extend(vectors)
            logger.info("Embedded passage batch %d-%d (%d vectors)", i, i + len(batch), len(vectors))

        return all_vectors

    async def embed_query(self, query: str) -> list[float]:
        """Embeds a user query."""
        vectors = await self._embed_batch([query], input_type="query")
        return vectors[0]


embedding_service = NvidiaEmbeddingService()
