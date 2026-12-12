from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes import auth, chat, health, sources, workspaces
from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.logger import get_logger, setup_logging

logger = get_logger("main")


@asynccontextmanager
async def lifespan(_: FastAPI):
    setup_logging()
    logger.info("Starting SmartDoc Backend...")
    try:
        await mongo_manager.connect()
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

    app.include_router(auth.router, prefix="/api/v1")
    app.include_router(health.router, prefix="/api/v1")
    app.include_router(workspaces.router, prefix="/api/v1")
    app.include_router(sources.router, prefix="/api/v1")
    app.include_router(chat.router, prefix="/api/v1")

    return app


app = create_app()
