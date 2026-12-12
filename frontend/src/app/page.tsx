"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  FileText,
  Upload,
  Send,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Database,
  Layers,
  Image as ImageIcon,
  Table as TableIcon,
} from "lucide-react";
import type { ChatTurn, IngestionProgress, SourceItem } from "@/types";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";
const WORKSPACE_ID = "ws_default";

export default function SmartDocPage() {
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, IngestionProgress>>({});
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [question, setQuestion] = useState("");
  const [topK, setTopK] = useState(6);
  const [responseLang, setResponseLang] = useState("auto");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [asking, setAsking] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const fetchSources = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/v1/sources?workspace_id=${WORKSPACE_ID}`);
      if (res.ok) {
        const data: SourceItem[] = await res.json();
        setSources(data);

        // Fetch latest job progress for any active sources
        const active = data.filter((s) => s.status === "pending" || s.status === "processing");
        for (const src of active) {
          const jRes = await fetch(`${API_URL}/api/v1/sources/${src.id}/jobs`);
          if (jRes.ok) {
            const jobs: IngestionProgress[] = await jRes.json();
            if (jobs.length > 0) {
              setProgressMap((prev) => ({ ...prev, [src.id]: jobs[0] }));
            }
          }
        }
      }
    } catch {
      // Backend might not be running yet
    }
  }, []);

  useEffect(() => {
    fetchSources();
  }, [fetchSources]);

  // Poll every 1.5s while any PDF is still processing
  useEffect(() => {
    const hasActive = sources.some((s) => s.status === "pending" || s.status === "processing");
    if (!hasActive) return;
    const timer = setInterval(fetchSources, 1500);
    return () => clearInterval(timer);
  }, [sources, fetchSources]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [turns]);

  const handleFileUpload = async (file: File) => {
    setUploadError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("workspace_id", WORKSPACE_ID);
      form.append("file", file);

      const res = await fetch(`${API_URL}/api/v1/sources/upload`, {
        method: "POST",
        body: form,
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || "Upload failed");
      }
      await fetchSources();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleDeleteSource = async (sourceId: string) => {
    setUploadError(null);
    setDeletingId(sourceId);
    try {
      const res = await fetch(`${API_URL}/api/v1/sources/${sourceId}`, { method: "DELETE" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || "Failed to delete PDF and Pinecone vectors");
      }
      setSources((prev) => prev.filter((s) => s.id !== sourceId));
      setProgressMap((prev) => {
        const next = { ...prev };
        delete next[sourceId];
        return next;
      });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeletingId(null);
    }
  };

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || asking) return;

    setAsking(true);
    setQuestion("");
    const userTurn: ChatTurn = { id: `u_${Date.now()}`, role: "user", content: trimmed };
    const loadingTurn: ChatTurn = {
      id: `a_${Date.now()}`,
      role: "assistant",
      content: "",
      retrieved_chunks: [],
      isLoading: true,
    };
    setTurns((prev) => [...prev, userTurn, loadingTurn]);

    try {
      const res = await fetch(`${API_URL}/api/v1/chat/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace_id: WORKSPACE_ID,
          session_id: sessionId,
          question: trimmed,
          top_k: topK,
          response_language: responseLang,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Query failed");
      setSessionId(data.session_id);
      setTurns((prev) => {
        const copy = [...prev];
        copy[copy.length - 1] = {
          id: data.assistant_message.id,
          role: "assistant",
          content: data.assistant_message.content,
          retrieved_chunks: data.assistant_message.retrieved_chunks,
          citations: data.assistant_message.citations,
          model_used: data.assistant_message.model_used,
          latency_ms: data.assistant_message.latency_ms,
          isLoading: false,
        };
        return copy;
      });
    } catch (err) {
      setTurns((prev) => {
        const copy = [...prev];
        copy[copy.length - 1] = {
          id: `err_${Date.now()}`,
          role: "assistant",
          content: `Error: ${err instanceof Error ? err.message : "Query failed"}`,
          isLoading: false,
        };
        return copy;
      });
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#FAF9F6] text-[#18181B]">
      {/* Classic Solid Header */}
      <header className="h-14 border-b border-[#E4E4E7] bg-[#FFFFFF] px-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded bg-[#1E3A8A] text-white flex items-center justify-center font-bold text-sm">
            SD
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight">SmartDoc</h1>
            <p className="text-xs text-[#52525B]">Multimodal PDF RAG · gpt-oss-20b + nemotron-3.5-embed-8b</p>
          </div>
        </div>
        <span className="text-xs px-2.5 py-1 rounded border border-[#E4E4E7] bg-[#FAF9F6] text-[#52525B]">
          REST API Mode
        </span>
      </header>

      {/* Main 2-Column Workspace */}
      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-0 max-w-[1600px] w-full mx-auto">
        {/* Left Panel: PDF Upload & Indexed Sources */}
        <section className="lg:col-span-4 border-r border-[#E4E4E7] bg-[#F3F2EE] p-5 flex flex-col gap-5">
          <div>
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[#52525B] mb-3">
              1. Upload Multimodal PDF
            </h2>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,application/pdf"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFileUpload(f);
              }}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="w-full border border-dashed border-[#A1A1AA] bg-[#FFFFFF] hover:border-[#1E3A8A] rounded-lg p-5 flex flex-col items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
            >
              {uploading ? (
                <Loader2 className="w-6 h-6 text-[#1E3A8A] animate-spin" />
              ) : (
                <Upload className="w-6 h-6 text-[#1E3A8A]" />
              )}
              <span className="text-sm font-medium">
                {uploading ? "Uploading PDF..." : "Click to upload PDF (Text, Tables, Images)"}
              </span>
              <span className="text-xs text-[#52525B]">Supports 100+ languages (EN, GU, HI, etc.)</span>
            </button>
            {uploadError && (
              <p className="mt-2 text-xs text-[#B91C1C] bg-[#FEE2E2] border border-[#FECACA] rounded px-3 py-2">
                {uploadError}
              </p>
            )}
          </div>

          <div className="flex-1 overflow-y-auto">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[#52525B] mb-3">
              Indexed PDFs ({sources.length})
            </h2>
            <div className="flex flex-col gap-3">
              {sources.length === 0 && (
                <div className="text-xs text-[#52525B] bg-[#FFFFFF] border border-[#E4E4E7] rounded-lg p-4">
                  No PDFs uploaded yet. Upload a PDF above to start multimodal indexing.
                </div>
              )}
              {sources.map((src) => {
                const prog = progressMap[src.id];
                const isProcessing = src.status === "pending" || src.status === "processing";
                return (
                  <div
                    key={src.id}
                    className="bg-[#FFFFFF] border border-[#E4E4E7] rounded-lg p-3.5 flex flex-col gap-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2 min-w-0">
                        <FileText className="w-4 h-4 text-[#1E3A8A] shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate">{src.title}</p>
                          <p className="text-xs text-[#52525B]">
                            {src.page_count} pages · Lang: {src.detected_language.toUpperCase()}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={deletingId === src.id}
                        onClick={() => handleDeleteSource(src.id)}
                        className="text-[#71717A] hover:text-[#B91C1C] p-1 cursor-pointer disabled:opacity-50"
                        title="Delete PDF & Pinecone vectors"
                      >
                        {deletingId === src.id ? (
                          <Loader2 className="w-4 h-4 animate-spin text-[#B91C1C]" />
                        ) : (
                          <Trash2 className="w-4 h-4" />
                        )}
                      </button>
                    </div>

                    {isProcessing && prog ? (
                      <div className="flex flex-col gap-1">
                        <div className="flex justify-between text-[11px] text-[#B45309] font-medium">
                          <span>{prog.stage}</span>
                          <span>{prog.progress_percent}%</span>
                        </div>
                        <div className="w-full h-1.5 bg-[#E4E4E7] rounded overflow-hidden">
                          <div
                            className="h-full bg-[#1E3A8A] transition-all duration-300"
                            style={{ width: `${prog.progress_percent}%` }}
                          />
                        </div>
                        <p className="text-[11px] text-[#52525B]">{prog.message}</p>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        {src.status === "indexed" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#DCFCE7] text-[#15803D] font-medium">
                            <CheckCircle2 className="w-3 h-3" /> Indexed ({src.chunk_count} chunks)
                          </span>
                        ) : src.status === "failed" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FEE2E2] text-[#B91C1C] font-medium">
                            <AlertCircle className="w-3 h-3" /> Failed
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FEF3C7] text-[#B45309] font-medium">
                            <Loader2 className="w-3 h-3 animate-spin" /> {src.status}
                          </span>
                        )}
                        {src.status === "indexed" && (
                          <span className="text-[#52525B]">
                            T:{src.text_chunk_count} · Tbl:{src.table_chunk_count} · Img:{src.image_chunk_count}
                          </span>
                        )}
                      </div>
                    )}
                    {src.error_message && (
                      <p className="text-[11px] text-[#B91C1C]">{src.error_message}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Right Panel: Chat + Retriever Top-K Step Inspector */}
        <section className="lg:col-span-8 flex flex-col bg-[#FFFFFF] h-[calc(100vh-3.5rem)]">
          {/* Query Controls Bar */}
          <div className="border-b border-[#E4E4E7] px-6 py-3 flex flex-wrap items-center justify-between gap-3 bg-[#FAF9F6]">
            <div className="flex items-center gap-2 text-xs font-medium text-[#52525B]">
              <Database className="w-4 h-4 text-[#1E3A8A]" />
              <span>2. Ask Questions & Inspect Retriever + Generation Steps</span>
            </div>
            <div className="flex items-center gap-3 text-xs">
              <label className="flex items-center gap-1.5">
                <span className="text-[#52525B]">Top-K:</span>
                <select
                  value={topK}
                  onChange={(e) => setTopK(Number(e.target.value))}
                  className="border border-[#E4E4E7] bg-[#FFFFFF] rounded px-2 py-1"
                >
                  <option value={3}>3 chunks</option>
                  <option value={6}>6 chunks</option>
                  <option value={10}>10 chunks</option>
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="text-[#52525B]">Output Lang:</span>
                <select
                  value={responseLang}
                  onChange={(e) => setResponseLang(e.target.value)}
                  className="border border-[#E4E4E7] bg-[#FFFFFF] rounded px-2 py-1"
                >
                  <option value="auto">Auto-detect</option>
                  <option value="English">English</option>
                  <option value="Gujarati">Gujarati (ગુજરાતી)</option>
                  <option value="Hindi">Hindi (हिन्दी)</option>
                </select>
              </label>
            </div>
          </div>

          {/* Messages & Step-by-Step Retriever Output */}
          <div className="flex-1 overflow-y-auto p-6 flex flex-col gap-6">
            {turns.length === 0 && (
              <div className="my-auto max-w-lg mx-auto text-center flex flex-col gap-2">
                <Layers className="w-8 h-8 text-[#1E3A8A] mx-auto" />
                <h3 className="text-base font-semibold">Ready for Multimodal PDF Q&A</h3>
                <p className="text-sm text-[#52525B]">
                  Upload a PDF on the left, wait for indexing to complete, and ask any question.
                  Every answer shows the exact Top-K retrieved text, tables, and image evidence alongside generation.
                </p>
              </div>
            )}

            {turns.map((turn) => (
              <div key={turn.id} className="flex flex-col gap-3">
                {turn.role === "user" ? (
                  <div className="self-end max-w-2xl bg-[#1E3A8A] text-white rounded-lg px-4 py-2.5 text-sm">
                    {turn.content}
                  </div>
                ) : (
                  <div className="flex flex-col gap-3 max-w-4xl">
                    {/* Step 1: Retriever Evidence Inspector */}
                    {turn.retrieved_chunks && turn.retrieved_chunks.length > 0 && (
                      <div className="border border-[#E4E4E7] bg-[#FAF9F6] rounded-lg p-4">
                        <div className="flex items-center justify-between mb-3">
                          <span className="text-xs font-semibold uppercase tracking-wider text-[#1E3A8A]">
                            Step 1 · Retriever (Top-{turn.retrieved_chunks.length} Chunks Retrieved)
                          </span>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                          {turn.retrieved_chunks.map((chunk, i) => (
                            <div
                              key={`${chunk.parent_id}_${i}`}
                              className="bg-[#FFFFFF] border border-[#E4E4E7] rounded p-3 text-xs flex flex-col gap-1.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-1 font-semibold text-[#18181B]">
                                  [{i + 1}]{" "}
                                  {chunk.kind === "image" ? (
                                    <ImageIcon className="w-3.5 h-3.5 text-[#1E3A8A]" />
                                  ) : chunk.kind === "table" ? (
                                    <TableIcon className="w-3.5 h-3.5 text-[#1E3A8A]" />
                                  ) : (
                                    <FileText className="w-3.5 h-3.5 text-[#1E3A8A]" />
                                  )}
                                  {chunk.kind.toUpperCase()} · p.{chunk.page_number ?? "?"}
                                </span>
                                <span className="font-mono text-[11px] text-[#52525B]">
                                  score {chunk.score.toFixed(3)}
                                </span>
                              </div>
                              <p className="text-[#52525B] line-clamp-3 whitespace-pre-wrap">
                                {chunk.content_preview}
                              </p>
                              {chunk.image_url && (
                                <img
                                  src={`${API_URL}${chunk.image_url}`}
                                  alt={`Extracted figure page ${chunk.page_number}`}
                                  className="mt-1 max-h-32 w-auto rounded border border-[#E4E4E7] object-contain"
                                />
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Step 2: Generated Answer */}
                    <div className="border border-[#E4E4E7] bg-[#FFFFFF] rounded-lg p-4">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-xs font-semibold uppercase tracking-wider text-[#52525B]">
                          Step 2 · Answer Generation ({turn.model_used || "gpt-oss-20b"})
                        </span>
                        {turn.latency_ms && (
                          <span className="font-mono text-[11px] text-[#52525B]">
                            {turn.latency_ms} ms
                          </span>
                        )}
                      </div>
                      <div className="text-sm leading-relaxed whitespace-pre-wrap">
                        {turn.isLoading ? (
                          <span className="inline-flex items-center gap-2 text-[#1E3A8A]">
                            <Loader2 className="w-4 h-4 animate-spin" />
                            Retrieving Top-{topK} chunks & generating answer...
                          </span>
                        ) : (
                          turn.content
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ))}
            <div ref={chatEndRef} />
          </div>

          {/* Composer */}
          <form onSubmit={handleAsk} className="border-t border-[#E4E4E7] p-4 bg-[#FAF9F6] flex gap-3">
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask anything about your PDFs (text, tables, charts, or any language)..."
              className="flex-1 border border-[#E4E4E7] bg-[#FFFFFF] rounded-lg px-4 py-2.5 text-sm focus:outline-none focus:border-[#1E3A8A]"
            />
            <button
              type="submit"
              disabled={asking || !question.trim()}
              className="bg-[#1E3A8A] hover:bg-[#172554] text-white px-5 py-2.5 rounded-lg text-sm font-medium inline-flex items-center gap-2 disabled:opacity-50 cursor-pointer"
            >
              <Send className="w-4 h-4" />
              Ask
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}
