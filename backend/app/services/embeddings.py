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

    def _get_client(self) -> AsyncOpenAI:
        if self._client is None:
            settings = get_settings()
            if not settings.NVIDIA_API_KEY:
                raise RuntimeError("NVIDIA_API_KEY is not configured in backend/.env")
            self._client = AsyncOpenAI(
                api_key=settings.NVIDIA_API_KEY,
                base_url=settings.NVIDIA_BASE_URL,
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
        except Exception as exc:
            logger.debug("Retrying embeddings without extra_body due to: %s", exc)
            response = await client.embeddings.create(
                model=settings.NVIDIA_EMBED_MODEL,
                input=texts,
                encoding_format="float",
            )
        return [item.embedding for item in response.data]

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
