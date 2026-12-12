from __future__ import annotations

from fastapi import APIRouter

from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.vector_store import pinecone_manager
from app.models.schemas import HealthOut

router = APIRouter(prefix="/health", tags=["Health"])


@router.get("", response_model=HealthOut)
async def health_check() -> HealthOut:
    settings = get_settings()
    mongo_ok = await mongo_manager.ping()
    return HealthOut(
        status="ok" if mongo_ok else "degraded",
        app_name=settings.APP_NAME,
        mongodb_connected=mongo_ok,
        pinecone_configured=pinecone_manager.is_configured(),
        groq_configured=bool(settings.GROQ_API_KEY),
        nvidia_configured=bool(settings.NVIDIA_API_KEY),
    )
