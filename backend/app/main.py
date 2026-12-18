from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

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
        logger.error("Database initialization failed: %s", type(exc).__name__)
    yield
    await mongo_manager.close()
    logger.info("SmartDoc Backend stopped.")


def create_app() -> FastAPI:
    settings = get_settings()
    is_prod = settings.is_production
    app = FastAPI(
        title="SmartDoc Multimodal RAG API",
        version="1.0.0",
        description="Multimodal PDF RAG backend using FastAPI, LangChain, Groq, NVIDIA Nemotron, MongoDB Atlas, and Pinecone.",
        lifespan=lifespan,
        docs_url=None if is_prod else "/docs",
        redoc_url=None if is_prod else "/redoc",
        openapi_url=None if is_prod else "/openapi.json",
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        if not request.url.path.startswith("/api/v1/auth/"):
            return await request_validation_exception_handler(request, exc)
        # FastAPI normally includes the invalid input, which may be a password
        # or even the entire login request.
        details = [
            {key: error[key] for key in ("loc", "type", "msg")}
            for error in exc.errors()
        ]
        return JSONResponse(status_code=422, content={"detail": details})

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        if request.url.path.startswith("/api/v1/auth/"):
            logger.error("Authentication request failed: %s", type(exc).__name__)
        else:
            logger.exception("Unhandled error on %s %s", request.method, request.url.path)
        return JSONResponse(
            status_code=500,
            content={"detail": "An unexpected error occurred. Please try again."},
        )

    app.include_router(auth.router, prefix="/api/v1")
    app.include_router(health.router, prefix="/api/v1")
    app.include_router(workspaces.router, prefix="/api/v1")
    app.include_router(sources.router, prefix="/api/v1")
    app.include_router(chat.router, prefix="/api/v1")

    return app


app = create_app()
