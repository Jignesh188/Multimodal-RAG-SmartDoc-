from __future__ import annotations

from datetime import datetime
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field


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
    content_hash: str
    detected_language: str = "en"
    status: Literal["pending", "processing", "indexed", "failed"]
    error_message: Optional[str] = None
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
