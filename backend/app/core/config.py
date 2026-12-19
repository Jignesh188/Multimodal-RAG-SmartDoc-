from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import List

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]
ENV_FILE = BACKEND_DIR / ".env"
_RUNTIME_BASE = Path("/tmp/smartdoc") if os.environ.get("VERCEL") else BACKEND_DIR


class Settings(BaseSettings):
    """Application settings loaded from backend/.env."""

    model_config = SettingsConfigDict(
        env_file=str(ENV_FILE),
        env_file_encoding="utf-8",
        extra="ignore",
        hide_input_in_errors=True,
    )

    # Application
    APP_NAME: str = "SmartDoc"
    APP_ENV: str = "development"
    LOG_LEVEL: str = "INFO"
    CORS_ORIGINS: str = "http://localhost:3000,http://127.0.0.1:3000"

    # JWT Authentication
    JWT_SECRET_KEY: str = "smartdoc-dev-secret-change-in-production"
    JWT_ALGORITHM: str = "HS256"
    JWT_EXPIRE_MINUTES: int = 1440

    CRON_SECRET: str = Field(default="", repr=False)

    # Legacy storage paths
    UPLOAD_DIR: str = str(_RUNTIME_BASE / "uploads")
    EXTRACTED_IMAGES_DIR: str = str(_RUNTIME_BASE / "extracted_images")
    LOG_DIR: str = str(_RUNTIME_BASE / "logs")

    # Groq Reasoning Model
    GROQ_API_KEY: str = ""
    GROQ_MODEL: str = "openai/gpt-oss-20b"

    # NVIDIA NIM Embeddings
    NVIDIA_API_KEY: str = ""
    NVIDIA_BASE_URL: str = "https://integrate.api.nvidia.com/v1"
    NVIDIA_EMBED_MODEL: str = "nvidia/nemotron-3.5-embed-8b"

    # OpenRouter Vision Model
    OPENROUTER_API_KEY: str = ""
    OPENROUTER_BASE_URL: str = "https://openrouter.ai/api/v1"
    OPENROUTER_VISION_MODEL: str = "nvidia/nemotron-3.5-super-vl:free"

    # MongoDB Atlas
    MONGODB_URI: str = "mongodb://localhost:27017"
    MONGODB_DB_NAME: str = "smartdoc"

    # Pinecone
    PINECONE_API_KEY: str = ""
    PINECONE_INDEX_NAME: str = "smartdoc-multimodal"
    PINECONE_CLOUD: str = "aws"
    PINECONE_REGION: str = "us-east-1"
    PINECONE_DIMENSION: int = 0  # 0 = auto-detect from embedding output

    # Concurrency, Chunking & RAG Tuning
    MAX_UPLOAD_SIZE_MB: int = Field(default=20, ge=1)
    PDF_EMBED_RPM: int = Field(default=0, ge=0)
    PDF_VISION_RPM: int = Field(default=20, ge=0)
    EMBEDDING_BATCH_SIZE: int = 32
    CHUNK_SIZE: int = 1000
    CHUNK_OVERLAP: int = 180
    DEFAULT_TOP_K: int = 6
    MAX_IMAGES_IN_CONTEXT: int = 3
    CACHE_MAX_SIZE: int = 512
    CACHE_TTL_SECONDS: int = 600

    @model_validator(mode="after")
    def _validate_production_secrets(self) -> "Settings":
        weak_secrets = {
            "smartdoc-dev-secret-change-in-production",
            "change_this_to_a_strong_random_secret_in_production",
            "",
        }
        if self.is_production and (
            self.JWT_SECRET_KEY.strip() in weak_secrets or len(self.JWT_SECRET_KEY.strip()) < 32
        ):
            raise ValueError("JWT_SECRET_KEY must be a strong secret (>=32 chars) in production.")
        return self

    @property
    def is_production(self) -> bool:
        return self.APP_ENV.strip().lower() == "production" or os.getenv("VERCEL_ENV") == "production"

    @property
    def cors_origins_list(self) -> List[str]:
        return [origin.strip() for origin in self.CORS_ORIGINS.split(",") if origin.strip()]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
