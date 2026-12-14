"""
Official MongoDB Atlas Collection Registry & Relational Schema Map for SmartDoc.

All collections are user-scoped (`user_id` -> `users._id`) and linked via explicit
primary keys (`_id`) and foreign keys (`workspace_id`, `source_id`, `session_id`, `parent_id`).
"""

from __future__ import annotations


class Collections:
    USERS = "users"
    AUTH_SESSIONS = "auth_sessions"
    WORKSPACES = "workspaces"
    SOURCES = "sources"
    DOCUMENT_CHUNKS = "document_chunks"
    RAW_EVIDENCE = "raw_evidence"
    INGESTION_JOBS = "ingestion_jobs"
    CHAT_SESSIONS = "chat_sessions"
    CHAT_MESSAGES = "chat_messages"
    RATE_LIMITS = "rate_limits"
