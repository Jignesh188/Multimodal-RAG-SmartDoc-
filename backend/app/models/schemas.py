from __future__ import annotations

from datetime import datetime
import re
from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator


_EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")


# ==========================================
# Authentication
# ==========================================

class PasswordInput(BaseModel):
    password: str = Field(..., min_length=1, max_length=128)

    @field_validator("password")
    @classmethod
    def check_bcrypt_limit(cls, value: str) -> str:
        if len(value.encode("utf-8")) > 72:
            raise ValueError("Password must be at most 72 UTF-8 bytes.")
        return value


class RegisterRequest(PasswordInput):
    full_name: str = Field(..., min_length=2, max_length=80)
    email: str = Field(..., min_length=5, max_length=160)
    password: str = Field(..., min_length=8, max_length=128)

    @field_validator("full_name")
    @classmethod
    def validate_full_name(cls, v: str) -> str:
        cleaned = v.strip()
        if len(cleaned) < 2:
            raise ValueError("Full name must be at least 2 characters.")
        return cleaned

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if not _EMAIL_RE.match(cleaned):
            raise ValueError("Please enter a valid email address.")
        return cleaned

    @field_validator("password")
    @classmethod
    def validate_password(cls, v: str) -> str:
        if not any(c.isupper() for c in v):
            raise ValueError("Password must contain at least one uppercase letter.")
        if not any(c.islower() for c in v):
            raise ValueError("Password must contain at least one lowercase letter.")
        if not any(c.isdigit() for c in v):
            raise ValueError("Password must contain at least one number.")
        return v


class LoginRequest(PasswordInput):
    email: str = Field(..., min_length=5, max_length=160)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if not _EMAIL_RE.match(cleaned):
            raise ValueError("Please enter a valid email address.")
        return cleaned


class UserOut(BaseModel):
    id: str
    email: str
    full_name: str
    preferred_language: str = "auto"
    created_at: datetime


class AuthResponse(BaseModel):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    user: UserOut


# ==========================================
# Workspaces
# ==========================================

class WorkspaceCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    description: str = Field(default="", max_length=500)


class WorkspaceOut(BaseModel):
    id: str
    user_id: str
    name: str
    description: str
    pinecone_namespace: str
    source_count: int = 0
    created_at: datetime
    updated_at: datetime


# ==========================================
# Sources & Multimodal Ingestion
# ==========================================

class SourceOut(BaseModel):
    id: str
    workspace_id: str
    user_id: str
    source_type: Literal["pdf"] = "pdf"
    title: str
    original_filename: str
    file_size_bytes: int
    page_count: int = 0
    pages_read: int = 0
    chunks_processed: int = 0
    chunks_total: int = 0
    searchable: bool = False
    published_page: int = 0
    retry_at: Optional[datetime] = None
    content_hash: str
    detected_language: str = "en"
    status: Literal["uploading", "pending", "processing", "indexed", "failed"]
    stage: str | None = None
    progress_percent: int = 0
    error_message: Optional[str] = None
    warnings: list[str] = Field(default_factory=list)
    delete_at: Optional[datetime] = None
    chunk_count: int = 0
    text_chunk_count: int = 0
    table_chunk_count: int = 0
    image_chunk_count: int = 0
    created_at: datetime
    updated_at: datetime


class IngestionJobOut(BaseModel):
    id: str
    source_id: str
    workspace_id: str
    stage: Literal[
        "queued",
        "extracting",
        "captioning_images",
        "chunking",
        "embedding",
        "upserting",
        "completed",
        "failed",
    ]
    progress_percent: int
    message: str = ""
    error_details: Optional[str] = None
    started_at: datetime
    completed_at: Optional[datetime] = None


# ==========================================
# Retrieval & Chat
# ==========================================

class RetrievedChunkOut(BaseModel):
    parent_id: str
    source_id: str
    source_title: str
    kind: Literal["text", "table", "image"]
    page_number: Optional[int] = None
    chunk_index: int = 0
    score: float
    language: str = "en"
    content_preview: str
    full_content: Optional[str] = None
    image_url: Optional[str] = None
    extracted_links: list[str] = Field(default_factory=list)


class CitationOut(BaseModel):
    index: int
    parent_id: str
    source_id: str
    title: str
    kind: Literal["text", "table", "image"]
    page_number: Optional[int] = None
    score: float
    snippet: str
    image_url: Optional[str] = None
    extracted_links: list[str] = Field(default_factory=list)


class ChatSessionCreate(BaseModel):
    workspace_id: str
    title: str = Field(default="New PDF Conversation", max_length=150)
    response_language: str = Field(default="auto", max_length=32)


class ChatSessionUpdate(BaseModel):
    title: str = Field(..., min_length=1, max_length=150)

    @field_validator("title")
    @classmethod
    def validate_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Title cannot be empty.")
        return cleaned


class ChatSessionOut(BaseModel):
    id: str
    workspace_id: str
    user_id: str
    title: str
    response_language: str
    created_at: datetime
    updated_at: datetime


class ChatQueryRequest(BaseModel):
    workspace_id: str
    session_id: Optional[str] = None
    question: str = Field(..., min_length=1, max_length=4000)
    top_k: int = Field(default=6, ge=1, le=20)
    max_images: int = Field(default=3, ge=0, le=6)
    response_language: str = Field(default="auto", max_length=32)


class ChatMessageOut(BaseModel):
    id: str
    session_id: str
    workspace_id: str
    role: Literal["user", "assistant"]
    content: str
    retrieved_chunks: list[RetrievedChunkOut] = Field(default_factory=list)
    citations: list[CitationOut] = Field(default_factory=list)
    model_used: Optional[str] = None
    latency_ms: Optional[int] = None
    created_at: datetime


class ChatQueryResponse(BaseModel):
    session_id: str
    user_message: ChatMessageOut
    assistant_message: ChatMessageOut


class HealthOut(BaseModel):
    status: str
    app_name: str
    mongodb_connected: bool
    pinecone_configured: bool
    groq_configured: bool
    nvidia_configured: bool
