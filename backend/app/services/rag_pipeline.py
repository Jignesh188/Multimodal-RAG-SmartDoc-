from __future__ import annotations

import re
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_groq import ChatGroq

from app.core.config import get_settings
from app.core.database import mongo_manager
from app.core.logger import get_logger
from app.core.vector_store import pinecone_manager
from app.models.schemas import (
    ChatMessageOut,
    ChatQueryRequest,
    ChatQueryResponse,
    CitationOut,
    RetrievedChunkOut,
)
from app.services.embeddings import embedding_service

logger = get_logger("rag_pipeline")


def _build_groq_llm(max_tokens: int = 2048, timeout: float = 60.0) -> ChatGroq:
    settings = get_settings()
    if not settings.GROQ_API_KEY:
        raise RuntimeError("GROQ_API_KEY is not configured in backend/.env")
    return ChatGroq(
        api_key=settings.GROQ_API_KEY,
        model=settings.GROQ_MODEL,
        temperature=0.2,
        max_tokens=max_tokens,
        timeout=timeout,
    )


_GREETING_WORDS = {
    "hi", "hii", "hello", "hey", "hola", "namaste", "yo", "sup",
    "good morning", "good afternoon", "good evening", "thanks",
    "thank you", "ok", "okay", "yes", "no", "test", "testing", "help",
}
_CONVERSATIONAL_REPLIES: dict[str, str] = {
    "hi": "Hi! How can I help you with your documents today?",
    "hii": "Hi! How can I help you with your documents today?",
    "hello": "Hello! Ask me anything about your uploaded PDFs.",
    "hey": "Hey! What would you like to know from your documents?",
    "hola": "Hello! How can I help you with your documents today?",
    "namaste": "Namaste! How can I help you with your documents today?",
    "yo": "Hey! How can I help with your PDFs?",
    "sup": "Hey! How can I help with your PDFs?",
    "good morning": "Good morning! How can I help you with your documents today?",
    "good afternoon": "Good afternoon! How can I help you with your documents today?",
    "good evening": "Good evening! How can I help you with your documents today?",
    "how are you": "I'm doing well, thanks! Upload a PDF or ask me anything about your documents.",
    "how are you doing": "I'm doing great, thanks! How can I help with your documents?",
    "whats up": "Ready to help! Ask me anything about your uploaded PDFs.",
    "what is up": "Ready to help! Ask me anything about your uploaded PDFs.",
    "thanks": "You're welcome! Let me know if you have any other questions.",
    "thank you": "You're welcome! Let me know if you need anything else.",
    "ok": "Got it! Let me know whenever you're ready with a question.",
    "okay": "Got it! Let me know whenever you're ready with a question.",
    "bye": "Goodbye! Feel free to come back anytime.",
    "goodbye": "Goodbye! Feel free to come back anytime.",
    "who are you": "I'm SmartDoc, your document assistant. Upload PDFs and ask questions to get cited answers.",
    "what can you do": "I can read your uploaded PDFs—including text, tables, and images—and answer questions with page citations.",
}
_PLACEHOLDER_TITLES = {"New conversation", "PDF Multimodal Session", "New PDF Conversation", ""}


def _match_simple_greeting(question: str) -> Optional[str]:
    """Return an instant reply for simple greetings/conversational messages, else None."""
    cleaned = re.sub(r"[^\w\s]", "", question.strip().lower())
    cleaned = " ".join(cleaned.split())
    if cleaned in _CONVERSATIONAL_REPLIES:
        return _CONVERSATIONAL_REPLIES[cleaned]
    return None


def _is_generic_or_greeting(text: str) -> bool:
    cleaned = re.sub(r"[^\w\s]", "", text.strip().lower())
    cleaned = " ".join(cleaned.split())
    if not cleaned:
        return True
    if cleaned in _GREETING_WORDS:
        return True
    words = cleaned.split()
    return len(words) < 2 and len(cleaned) < 12


def _derive_session_title(question: str) -> str:
    cleaned = " ".join(question.strip().split())
    if not cleaned or _is_generic_or_greeting(cleaned):
        return "New conversation"
    return cleaned if len(cleaned) <= 60 else f"{cleaned[:57].rstrip()}..."


def _clean_generated_title(raw: str) -> str:
    title = raw.strip().strip("\"'`*_#")
    title = re.sub(r"\s+", " ", title).strip(" .:-")
    if not title:
        return ""
    return title if len(title) <= 60 else f"{title[:57].rstrip()}..."


async def _ensure_session(
    workspace_id: str,
    user_id: str,
    session_id: Optional[str],
    response_language: str,
) -> str:
    db = mongo_manager.db
    if session_id:
        existing = await db["chat_sessions"].find_one(
            {"_id": session_id, "workspace_id": workspace_id, "user_id": user_id}
        )
        if existing:
            return session_id

    new_id = f"ses_{uuid.uuid4().hex[:16]}"
    now = datetime.now(timezone.utc)
    await db["chat_sessions"].insert_one(
        {
            "_id": new_id,
            "workspace_id": workspace_id,
            "user_id": user_id,
            "title": "New conversation",
            "title_generated": False,
            "response_language": response_language,
            "created_at": now,
            "updated_at": now,
        }
    )
    return new_id


async def _maybe_generate_llm_title(
    session_id: str,
    user_id: str,
    updated_at: datetime,
) -> None:
    """Generate a concise ChatGPT-style conversation title via LLM once substantive context exists."""
    db = mongo_manager.db
    session = await db["chat_sessions"].find_one({"_id": session_id, "user_id": user_id})
    if not session:
        return

    current_title = str(session.get("title", "")).strip()
    already_generated = bool(session.get("title_generated", False))
    if (
        already_generated
        and current_title not in _PLACEHOLDER_TITLES
        and not _is_generic_or_greeting(current_title)
    ):
        return

    msgs = await (
        db["chat_messages"]
        .find({"session_id": session_id, "user_id": user_id})
        .sort("created_at", 1)
        .to_list(length=8)
    )
    substantive_user_msgs = [
        m["content"]
        for m in msgs
        if m.get("role") == "user" and not _is_generic_or_greeting(str(m.get("content", "")))
    ]
    if not substantive_user_msgs:
        return

    convo_lines = [
        f"{m['role'].capitalize()}: {str(m.get('content', ''))[:400]}"
        for m in msgs[-4:]
    ]
    fallback = _derive_session_title(substantive_user_msgs[0])
    new_title = fallback

    try:
        llm = _build_groq_llm(max_tokens=24, timeout=10.0)
        res = await llm.ainvoke(
            [
                SystemMessage(
                    content=(
                        "Generate a concise, professional 3 to 6 word title summarizing the main topic "
                        "of this conversation. Output ONLY the title text without quotes, markdown, or trailing punctuation."
                    )
                ),
                HumanMessage(content="\n".join(convo_lines)),
            ]
        )
        raw_title = res.content if isinstance(res.content, str) else str(res.content)
        cleaned = _clean_generated_title(raw_title)
        if cleaned and not _is_generic_or_greeting(cleaned):
            new_title = cleaned
    except Exception as exc:
        logger.debug("LLM title generation fallback for session=%s: %s", session_id, exc)

    await db["chat_sessions"].update_one(
        {"_id": session_id, "user_id": user_id},
        {"$set": {"title": new_title, "title_generated": True, "updated_at": updated_at}},
    )


async def execute_rag_query(req: ChatQueryRequest, user_id: str) -> ChatQueryResponse:
    """
    Executes the Multimodal RAG pipeline over REST:
    1. Embed query via NVIDIA nemotron-3.5-embed-8b
    2. Vector similarity search in Pinecone namespace (Top-K)
    3. Hydrate raw evidence (text, tables, image URLs & captions) from MongoDB Atlas
    4. Generate grounded answer using Groq gpt-oss-20b
    5. Persist user & assistant messages with retrieved_chunks and citations
    """
    start_total = time.perf_counter()
    db = mongo_manager.db
    settings = get_settings()

    workspace = await db["workspaces"].find_one({"_id": req.workspace_id})
    if not workspace:
        raise ValueError(f"Workspace {req.workspace_id} not found")
    namespace = workspace["pinecone_namespace"]

    session_id = await _ensure_session(
        req.workspace_id,
        user_id,
        req.session_id,
        req.response_language,
    )
    now = datetime.now(timezone.utc)
    user_msg_id = f"msg_{uuid.uuid4().hex[:16]}"

    user_doc = {
        "_id": user_msg_id,
        "session_id": session_id,
        "workspace_id": req.workspace_id,
        "user_id": user_id,
        "role": "user",
        "content": req.question,
        "retrieved_chunks": [],
        "citations": [],
        "model_used": None,
        "latency_ms": None,
        "created_at": now,
    }
    await db["chat_messages"].insert_one(user_doc)

    # Fast-path for simple greetings & basic conversational messages (no RAG/embeddings)
    instant_reply = _match_simple_greeting(req.question)
    if instant_reply is not None:
        latency_ms = int((time.perf_counter() - start_total) * 1000)
        asst_msg_id = f"msg_{uuid.uuid4().hex[:16]}"
        asst_now = datetime.now(timezone.utc)
        asst_doc = {
            "_id": asst_msg_id,
            "session_id": session_id,
            "workspace_id": req.workspace_id,
            "user_id": user_id,
            "role": "assistant",
            "content": instant_reply,
            "retrieved_chunks": [],
            "citations": [],
            "model_used": None,
            "latency_ms": latency_ms,
            "created_at": asst_now,
        }
        await db["chat_messages"].insert_one(asst_doc)
        await db["chat_sessions"].update_one(
            {"_id": session_id},
            {"$set": {"updated_at": asst_now}},
        )
        return ChatQueryResponse(
            session_id=session_id,
            user_message=ChatMessageOut(
                id=user_msg_id,
                session_id=session_id,
                workspace_id=req.workspace_id,
                role="user",
                content=req.question,
                created_at=now,
            ),
            assistant_message=ChatMessageOut(
                id=asst_msg_id,
                session_id=session_id,
                workspace_id=req.workspace_id,
                role="assistant",
                content=instant_reply,
                retrieved_chunks=[],
                citations=[],
                model_used=None,
                latency_ms=latency_ms,
                created_at=asst_now,
            ),
        )

    # 1. Embed query & search Pinecone
    logger.info("RAG query started | workspace=%s | top_k=%d | question=%s", req.workspace_id, req.top_k, req.question[:80])
    query_vec = await embedding_service.embed_query(req.question)
    matches = await pinecone_manager.query_vectors(
        namespace=namespace,
        query_vector=query_vec,
        top_k=req.top_k,
    )
    logger.info("Pinecone returned %d matches", len(matches))

    # 2. Hydrate raw evidence from MongoDB Atlas
    parent_ids = [str(m.get("parent_id", "")) for m in matches if m.get("parent_id")]
    raw_by_parent: dict[str, dict[str, Any]] = {}
    if parent_ids:
        cursor = db["raw_evidence"].find(
            {"parent_id": {"$in": parent_ids}, "workspace_id": req.workspace_id, "user_id": user_id}
        )
        async for doc in cursor:
            raw_by_parent[doc["parent_id"]] = doc

    retrieved_chunks: list[RetrievedChunkOut] = []
    citations: list[CitationOut] = []
    context_blocks: list[str] = []
    images_in_context = 0

    for match in matches:
        parent_id = str(match.get("parent_id", ""))
        raw = raw_by_parent.get(parent_id, {})
        kind = raw.get("kind", match.get("kind", "text"))
        if kind == "image":
            if images_in_context >= req.max_images:
                continue
            images_in_context += 1
        idx = len(citations) + 1
        source_id = raw.get("source_id", match.get("source_id", ""))
        source_title = raw.get("source_title", match.get("source_title", "PDF Document"))
        page_number = raw.get("page_number", match.get("page_number"))
        chunk_index = int(raw.get("chunk_index", match.get("chunk_index", 0)))
        language = raw.get("language", match.get("language", "en"))
        links = raw.get("extracted_links", match.get("extracted_links", [])) or []
        image_url = raw.get("image_url")
        raw_text = raw.get("raw_content", match.get("text", ""))
        score = round(float(match.get("score", 0.0)), 4)

        retrieved_chunks.append(
            RetrievedChunkOut(
                parent_id=parent_id,
                source_id=source_id,
                source_title=source_title,
                kind=kind,
                page_number=page_number,
                chunk_index=chunk_index,
                score=score,
                language=language,
                content_preview=raw_text[:500],
                full_content=raw_text,
                image_url=image_url,
                extracted_links=links,
            )
        )

        citations.append(
            CitationOut(
                index=idx,
                parent_id=parent_id,
                source_id=source_id,
                title=source_title,
                kind=kind,
                page_number=page_number,
                score=score,
                snippet=raw_text[:260],
                image_url=image_url,
                extracted_links=links,
            )
        )

        label = f"[{idx}] Source: {source_title} | Page: {page_number or '?'} | Type: {kind.upper()}"
        if kind == "image":
            context_blocks.append(f"{label}\nImage Visual Description: {raw_text}")
        else:
            context_blocks.append(f"{label}\n{raw_text}")

    # 3. Grounded Generation via Groq (openai/gpt-oss-20b)
    if not retrieved_chunks:
        answer_text = (
            "No matching evidence was found in this workspace's indexed PDFs. "
            "Please upload a PDF or rephrase your question."
        )
    else:
        lang_instruction = (
            "Answer in English by default, or naturally in the language the user writes in (such as Hindi or Gujarati)."
            if req.response_language in ("auto", "en", "")
            else f"Respond in {req.response_language}."
        )
        system_prompt = (
            "You are SmartDoc, an expert multimodal document intelligence assistant. "
            "Answer the user's question strictly using the retrieved PDF evidence below "
            "(which includes text paragraphs, Markdown tables, and visual descriptions of extracted charts/images). "
            "Cite supporting evidence inline using [1], [2], etc. matching the evidence numbers. "
            "If the evidence does not contain the answer, state that clearly without fabricating facts. "
            f"{lang_instruction}"
        )
        user_prompt = (
            "RETRIEVED MULTIMODAL EVIDENCE:\n\n"
            + "\n\n---\n\n".join(context_blocks)
            + f"\n\nUSER QUESTION:\n{req.question}"
        )

        llm = _build_groq_llm()
        logger.info("Generating answer via Groq model=%s", settings.GROQ_MODEL)
        response = await llm.ainvoke(
            [SystemMessage(content=system_prompt), HumanMessage(content=user_prompt)]
        )
        answer_text = response.content.strip() if isinstance(response.content, str) else str(response.content)

    latency_ms = int((time.perf_counter() - start_total) * 1000)
    logger.info("RAG query complete | session=%s | latency_ms=%d", session_id, latency_ms)

    asst_msg_id = f"msg_{uuid.uuid4().hex[:16]}"
    asst_now = datetime.now(timezone.utc)

    asst_doc = {
        "_id": asst_msg_id,
        "session_id": session_id,
        "workspace_id": req.workspace_id,
        "user_id": user_id,
        "role": "assistant",
        "content": answer_text,
        "retrieved_chunks": [c.model_dump() for c in retrieved_chunks],
        "citations": [c.model_dump() for c in citations],
        "model_used": settings.GROQ_MODEL,
        "latency_ms": latency_ms,
        "created_at": asst_now,
    }
    await db["chat_messages"].insert_one(asst_doc)
    await db["chat_sessions"].update_one(
        {"_id": session_id},
        {"$set": {"updated_at": asst_now}},
    )
    await _maybe_generate_llm_title(session_id=session_id, user_id=user_id, updated_at=asst_now)

    user_out = ChatMessageOut(
        id=user_msg_id,
        session_id=session_id,
        workspace_id=req.workspace_id,
        role="user",
        content=req.question,
        created_at=now,
    )
    asst_out = ChatMessageOut(
        id=asst_msg_id,
        session_id=session_id,
        workspace_id=req.workspace_id,
        role="assistant",
        content=answer_text,
        retrieved_chunks=retrieved_chunks,
        citations=citations,
        model_used=settings.GROQ_MODEL,
        latency_ms=latency_ms,
        created_at=asst_now,
    )

    return ChatQueryResponse(
        session_id=session_id,
        user_message=user_out,
        assistant_message=asst_out,
    )
