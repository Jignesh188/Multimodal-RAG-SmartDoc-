"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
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
  LogOut,
} from "lucide-react";
import { authHeaders, clearAuth, getStoredUser, getToken } from "@/lib/auth";
import type { ChatTurn, IngestionProgress, SourceItem, UserProfile, WorkspaceItem } from "@/types";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

export default function WorkspacePage() {
  const router = useRouter();
  const [user, setUser] = useState<UserProfile | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceItem | null>(null);
  const [authChecking, setAuthChecking] = useState(true);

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

  const handleLogout = useCallback(() => {
    clearAuth();
    router.push("/login");
  }, [router]);

  // Verify JWT & load user's default workspace
  useEffect(() => {
    const token = getToken();
    if (!token) {
      router.replace("/login");
      return;
    }

    const stored = getStoredUser();
    if (stored) setUser(stored);

    const init = async () => {
      try {
        const meRes = await fetch(`${API_URL}/api/v1/auth/me`, {
          headers: authHeaders(),
        });
        if (meRes.status === 401) {
          handleLogout();
          return;
        }
        if (meRes.ok) {
          const meData: UserProfile = await meRes.json();
          setUser(meData);
        }

        const wsRes = await fetch(`${API_URL}/api/v1/workspaces`, {
          headers: authHeaders(),
        });
        if (wsRes.ok) {
          const list: WorkspaceItem[] = await wsRes.json();
          if (list.length > 0) setWorkspace(list[0]);
        }
      } finally {
        setAuthChecking(false);
      }
    };

    init();
  }, [router, handleLogout]);

  const fetchSources = useCallback(async () => {
    if (!workspace) return;
    try {
      const res = await fetch(`${API_URL}/api/v1/sources?workspace_id=${workspace.id}`, {
        headers: authHeaders(),
      });
      if (res.status === 401) {
        handleLogout();
        return;
      }
      if (res.ok) {
        const data: SourceItem[] = await res.json();
        setSources(data);

        const active = data.filter((s) => s.status === "pending" || s.status === "processing");
        for (const src of active) {
          const jRes = await fetch(`${API_URL}/api/v1/sources/${src.id}/jobs`, {
            headers: authHeaders(),
          });
          if (jRes.ok) {
            const jobs: IngestionProgress[] = await jRes.json();
            if (jobs.length > 0) {
              setProgressMap((prev) => ({ ...prev, [src.id]: jobs[0] }));
            }
          }
        }
      }
    } catch {
      // Backend unreachable
    }
  }, [workspace, handleLogout]);

  useEffect(() => {
    fetchSources();
  }, [fetchSources]);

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
    if (!workspace) return;
    setUploadError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("workspace_id", workspace.id);
      form.append("file", file);

      const res = await fetch(`${API_URL}/api/v1/sources/upload`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
      if (res.status === 401) {
        handleLogout();
        return;
      }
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
      const res = await fetch(`${API_URL}/api/v1/sources/${sourceId}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (res.status === 401) {
        handleLogout();
        return;
      }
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
    if (!trimmed || asking || !workspace) return;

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
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          workspace_id: workspace.id,
          session_id: sessionId,
          question: trimmed,
          top_k: topK,
          response_language: responseLang,
        }),
      });
      if (res.status === 401) {
        handleLogout();
        return;
      }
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

  if (authChecking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#FAF9F6] text-[#111111]">
        <div className="flex items-center gap-2 text-sm text-[#52525B]">
          <Loader2 className="w-4 h-4 animate-spin text-[#111111]" />
          Loading workspace...
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#FAF9F6] text-[#111111]">
      {/* Classic Solid Header */}
      <header className="h-14 border-b border-[#E4E4E7] bg-[#FFFFFF] px-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link href="/" className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded bg-[#111111] text-[#FFFFFF] flex items-center justify-center font-bold text-xs">
              SD
            </div>
            <div>
              <h1 className="text-sm font-semibold tracking-tight leading-none">SmartDoc</h1>
              <p className="text-[11px] text-[#71717A] mt-0.5">
                {workspace?.name || "Workspace"} · gpt-oss-20b
              </p>
            </div>
          </Link>
        </div>

        <div className="flex items-center gap-3">
          {user && (
            <span className="hidden sm:inline-block text-xs text-[#52525B]">
              {user.full_name}
            </span>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="text-xs font-medium text-[#52525B] hover:text-[#111111] border border-[#E4E4E7] bg-[#FAF9F6] hover:bg-[#F4F4F5] px-3 py-1.5 rounded-md inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out
          </button>
        </div>
      </header>

      {/* Main 2-Column Workspace */}
      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-0 max-w-[1600px] w-full mx-auto">
        {/* Left Panel: PDF Upload & Indexed Sources */}
        <section className="lg:col-span-4 border-r border-[#E4E4E7] bg-[#F4F4F5] p-5 flex flex-col gap-5">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#52525B] mb-3">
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
              disabled={uploading || !workspace}
              onClick={() => fileInputRef.current?.click()}
              className="w-full border border-dashed border-[#A1A1AA] bg-[#FFFFFF] hover:border-[#111111] rounded-lg p-5 flex flex-col items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
            >
              {uploading ? (
                <Loader2 className="w-6 h-6 text-[#111111] animate-spin" />
              ) : (
                <Upload className="w-6 h-6 text-[#111111]" />
              )}
              <span className="text-sm font-medium text-[#111111]">
                {uploading ? "Uploading PDF..." : "Click to upload PDF (Text, Tables, Images)"}
              </span>
              <span className="text-xs text-[#71717A]">Supports 100+ languages (EN, GU, HI, etc.)</span>
            </button>
            {uploadError && (
              <p className="mt-2 text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded px-3 py-2">
                {uploadError}
              </p>
            )}
          </div>

          <div className="flex-1 overflow-y-auto">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#52525B] mb-3">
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
                        <FileText className="w-4 h-4 text-[#111111] shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate">{src.title}</p>
                          <p className="text-xs text-[#71717A]">
                            {src.page_count} pages · Lang: {src.detected_language.toUpperCase()}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={deletingId === src.id}
                        onClick={() => handleDeleteSource(src.id)}
                        className="text-[#71717A] hover:text-[#991B1B] p-1 cursor-pointer disabled:opacity-50"
                        title="Delete PDF & Pinecone vectors"
                      >
                        {deletingId === src.id ? (
                          <Loader2 className="w-4 h-4 animate-spin text-[#991B1B]" />
                        ) : (
                          <Trash2 className="w-4 h-4" />
                        )}
                      </button>
                    </div>

                    {isProcessing && prog ? (
                      <div className="flex flex-col gap-1">
                        <div className="flex justify-between text-[11px] text-[#52525B] font-medium">
                          <span>{prog.stage}</span>
                          <span>{prog.progress_percent}%</span>
                        </div>
                        <div className="w-full h-1.5 bg-[#E4E4E7] rounded overflow-hidden">
                          <div
                            className="h-full bg-[#111111] transition-all duration-300"
                            style={{ width: `${prog.progress_percent}%` }}
                          />
                        </div>
                        <p className="text-[11px] text-[#71717A]">{prog.message}</p>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        {src.status === "indexed" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#F4F4F5] text-[#111111] border border-[#E4E4E7] font-medium">
                            <CheckCircle2 className="w-3 h-3" /> Indexed ({src.chunk_count} chunks)
                          </span>
                        ) : src.status === "failed" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FEF2F2] text-[#991B1B] border border-[#FECACA] font-medium">
                            <AlertCircle className="w-3 h-3" /> Failed
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FAF9F6] text-[#52525B] border border-[#E4E4E7] font-medium">
                            <Loader2 className="w-3 h-3 animate-spin" /> {src.status}
                          </span>
                        )}
                        {src.status === "indexed" && (
                          <span className="text-[#71717A]">
                            T:{src.text_chunk_count} · Tbl:{src.table_chunk_count} · Img:{src.image_chunk_count}
                          </span>
                        )}
                      </div>
                    )}
                    {src.error_message && (
                      <p className="text-[11px] text-[#991B1B]">{src.error_message}</p>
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
              <Database className="w-4 h-4 text-[#111111]" />
              <span>2. Ask Questions &amp; Inspect Retriever + Generation Steps</span>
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
                <Layers className="w-8 h-8 text-[#111111] mx-auto" />
                <h3 className="text-base font-semibold">Ready for Multimodal PDF Q&amp;A</h3>
                <p className="text-sm text-[#52525B]">
                  Upload a PDF on the left, wait for indexing to complete, and ask any question.
                  Every answer shows the exact Top-K retrieved text, tables, and image evidence alongside generation.
                </p>
              </div>
            )}

            {turns.map((turn) => (
              <div key={turn.id} className="flex flex-col gap-3">
                {turn.role === "user" ? (
                  <div className="self-end max-w-2xl bg-[#111111] text-[#FFFFFF] rounded-lg px-4 py-2.5 text-sm">
                    {turn.content}
                  </div>
                ) : (
                  <div className="flex flex-col gap-3 max-w-4xl">
                    {/* Step 1: Retriever Evidence Inspector */}
                    {turn.retrieved_chunks && turn.retrieved_chunks.length > 0 && (
                      <div className="border border-[#E4E4E7] bg-[#FAF9F6] rounded-lg p-4">
                        <div className="flex items-center justify-between mb-3">
                          <span className="text-xs font-semibold uppercase tracking-wider text-[#111111]">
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
                                <span className="inline-flex items-center gap-1 font-semibold text-[#111111]">
                                  [{i + 1}]{" "}
                                  {chunk.kind === "image" ? (
                                    <ImageIcon className="w-3.5 h-3.5 text-[#111111]" />
                                  ) : chunk.kind === "table" ? (
                                    <TableIcon className="w-3.5 h-3.5 text-[#111111]" />
                                  ) : (
                                    <FileText className="w-3.5 h-3.5 text-[#111111]" />
                                  )}
                                  {chunk.kind.toUpperCase()} · p.{chunk.page_number ?? "?"}
                                </span>
                                <span className="font-mono text-[11px] text-[#71717A]">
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
                          <span className="font-mono text-[11px] text-[#71717A]">
                            {turn.latency_ms} ms
                          </span>
                        )}
                      </div>
                      <div className="text-sm leading-relaxed whitespace-pre-wrap text-[#111111]">
                        {turn.isLoading ? (
                          <span className="inline-flex items-center gap-2 text-[#52525B]">
                            <Loader2 className="w-4 h-4 animate-spin text-[#111111]" />
                            Retrieving Top-{topK} chunks &amp; generating answer...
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
              className="flex-1 border border-[#E4E4E7] bg-[#FFFFFF] rounded-md px-4 py-2.5 text-sm text-[#111111] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#111111]"
            />
            <button
              type="submit"
              disabled={asking || !question.trim() || !workspace}
              className="bg-[#111111] hover:bg-[#27272A] text-[#FFFFFF] px-5 py-2.5 rounded-md text-sm font-medium inline-flex items-center gap-2 disabled:opacity-50 cursor-pointer"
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
