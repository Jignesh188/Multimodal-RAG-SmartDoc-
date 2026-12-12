from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes import chat, health, sources, workspaces
from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.logger import get_logger, setup_logging

logger = get_logger("main")


async def _seed_defaults() -> None:
    """Ensure default user and default workspace exist in MongoDB Atlas."""
    db = mongo_manager.db
    now = datetime.now(timezone.utc)
    await db["users"].update_one(
        {"_id": "usr_default"},
        {
            "$setOnInsert": {
                "_id": "usr_default",
                "email": "default@smartdoc.local",
                "full_name": "SmartDoc User",
                "preferred_language": "auto",
                "created_at": now,
                "updated_at": now,
            }
        },
        upsert=True,
    )
    await db["workspaces"].update_one(
        {"_id": "ws_default"},
        {
            "$setOnInsert": {
                "_id": "ws_default",
                "user_id": "usr_default",
                "name": "Default Workspace",
                "description": "Primary multimodal PDF knowledge base",
                "pinecone_namespace": "ws_default",
                "created_at": now,
                "updated_at": now,
            }
        },
        upsert=True,
    )


@asynccontextmanager
async def lifespan(_: FastAPI):
    setup_logging()
    logger.info("Starting SmartDoc Backend...")
    try:
        await mongo_manager.connect()
        await _seed_defaults()
    except Exception as exc:
        logger.error("MongoDB Atlas startup warning (check MONGODB_URI in backend/.env): %s", exc)
    yield
    await mongo_manager.close()
    logger.info("SmartDoc Backend stopped.")


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="SmartDoc Multimodal RAG API",
        version="1.0.0",
        description="Multimodal PDF RAG backend using FastAPI, LangChain, Groq, NVIDIA Nemotron, MongoDB Atlas, and Pinecone.",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.include_router(health.router, prefix="/api/v1")
    app.include_router(workspaces.router, prefix="/api/v1")
    app.include_router(sources.router, prefix="/api/v1")
    app.include_router(chat.router, prefix="/api/v1")

    return app


app = create_app()
