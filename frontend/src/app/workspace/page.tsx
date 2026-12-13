"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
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
        throw new Error(body.detail || "Failed to delete");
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
      <div
        className="min-h-screen flex items-center justify-center"
        style={{ background: "var(--paper)", color: "var(--ink)" }}
      >
        <div className="text-sm" style={{ color: "var(--ink-80)" }}>
          Loading workspace...
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen grid" style={{ gridTemplateColumns: "196px minmax(380px, 1fr) 290px", minWidth: "900px", height: "100vh", background: "var(--paper)" }}>
      {/* Sidebar */}
      <aside
        className="flex flex-col gap-5 p-4 border-r overflow-y-auto"
        style={{ borderColor: "var(--line)", background: "var(--surface)" }}
      >
        <Link href="/" className="inline-flex items-center gap-2.5 no-underline" style={{ color: "var(--ink)" }}>
          <span
            className="inline-block w-5 h-6"
            style={{
              background: "var(--accent)",
              clipPath: "polygon(0 0, 62% 0, 100% 32%, 100% 100%, 0 100%)",
            }}
            aria-hidden="true"
          />
          <span className="font-semibold text-xl tracking-[-0.045em]">smartdoc</span>
        </Link>

        <div
          className="flex items-center justify-between px-3 py-2.5 border rounded-lg"
          style={{ borderColor: "var(--line)", background: "var(--paper)", fontSize: "15px" }}
        >
          {workspace?.name || "My Workspace"}
          <span
            className="inline-block w-[7px] h-[7px] border-r-[1.5px] border-b-[1.5px]"
            style={{ borderColor: "var(--ink)", transform: "rotate(45deg)" }}
          />
        </div>

        <ul className="flex flex-col gap-0.5" style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {["Chat", "Sources", "History", "Settings"].map((item, i) => (
            <li
              key={item}
              className="flex items-center gap-2.5 px-3 py-2.5 rounded-lg"
              style={{
                background: i === 0 ? "var(--paper)" : "transparent",
                color: "var(--ink)",
              }}
            >
              <span
                className="inline-block w-2 h-2 rounded-full border"
                style={{
                  borderColor: i === 0 ? "var(--accent)" : "var(--line)",
                  background: i === 0 ? "var(--accent)" : "transparent",
                }}
              />
              {item}
            </li>
          ))}
        </ul>

        <div className="mt-auto flex flex-col gap-1.5 text-[15px]">
          <span>{user?.full_name || "User"}</span>
          <button
            type="button"
            onClick={handleLogout}
            className="uppercase tracking-[0.08em] text-left cursor-pointer bg-transparent border-0 p-0"
            style={{
              color: "var(--ink-80)",
              fontSize: "14px",
              fontFamily: "ui-monospace, Menlo, Consolas, monospace",
            }}
          >
            Sign out
          </button>
        </div>
      </aside>

      {/* Main Chat */}
      <div className="flex flex-col" style={{ minHeight: 0 }}>
        <div
          className="flex items-center justify-between gap-3 h-14 px-5 border-b"
          style={{ borderColor: "var(--line)" }}
        >
          <strong className="font-medium">Q&amp;A Session</strong>
          <span className="flex items-center gap-2">
            <span
              className="inline-flex items-center h-6 px-2.5 rounded-3xl border uppercase tracking-[0.06em]"
              style={{
                borderColor: "var(--line)",
                color: "var(--ink)",
                fontSize: "14px",
                fontFamily: "ui-monospace, Menlo, Consolas, monospace",
              }}
            >
              Top-K {topK}
            </span>
            <span
              className="inline-flex items-center h-6 px-2.5 rounded-3xl border uppercase tracking-[0.06em]"
              style={{
                borderColor: "var(--line)",
                color: "var(--ink)",
                fontSize: "14px",
                fontFamily: "ui-monospace, Menlo, Consolas, monospace",
              }}
            >
              Auto
            </span>
          </span>
        </div>

        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-[18px]">
          {turns.length === 0 && (
            <div className="my-auto text-center flex flex-col gap-2 max-w-lg mx-auto">
              <h3 className="font-medium text-base">Ready for Q&amp;A</h3>
              <p className="text-sm" style={{ color: "var(--ink-80)" }}>
                Upload a PDF in the right panel, wait for indexing, and ask any question.
              </p>
            </div>
          )}

          {turns.map((turn) => (
            <div key={turn.id}>
              {turn.role === "user" ? (
                <div
                  className="self-end max-w-[78%] ml-auto px-3.5 py-2.5 rounded-[14px] text-sm"
                  style={{
                    background: "var(--ink)",
                    color: "var(--paper)",
                    borderRadius: "14px 14px 4px 14px",
                  }}
                >
                  {turn.content}
                </div>
              ) : (
                <div className="flex flex-col gap-2.5 max-w-[92%] text-sm leading-[1.55]">
                  {turn.isLoading ? (
                    <span style={{ color: "var(--ink-80)" }}>Generating answer...</span>
                  ) : (
                    turn.content
                  )}
                  {turn.model_used && (
                    <p
                      className="uppercase tracking-[0.08em] text-xs"
                      style={{
                        color: "var(--ink-80)",
                        fontFamily: "ui-monospace, Menlo, Consolas, monospace",
                      }}
                    >
                      {turn.model_used} · {turn.latency_ms} ms · {turn.retrieved_chunks?.length || 0} sources
                    </p>
                  )}
                </div>
              )}
            </div>
          ))}
          <div ref={chatEndRef} />
        </div>

        <div
          className="flex items-center gap-2.5 m-5 mt-0 px-4 py-2 border rounded-[1000px]"
          style={{ borderColor: "var(--line)", background: "var(--surface)", color: "var(--ink-80)" }}
        >
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleAsk(e as any);
              }
            }}
            placeholder="Ask about text, tables or charts"
            className="flex-1 bg-transparent border-0 outline-none"
            style={{ color: "var(--ink)" }}
          />
          <button
            type="button"
            onClick={(e) => handleAsk(e as any)}
            disabled={asking || !question.trim()}
            className="pill pill--solid"
            style={{
              position: "relative",
              isolation: "isolate",
              overflow: "hidden",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              padding: "10px 14px",
              border: `1px solid var(--accent-text)`,
              borderRadius: "1000px",
              background: "var(--accent-text)",
              color: "var(--paper)",
              font: "400 14px/1.3 ui-monospace, Menlo, Consolas, monospace",
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              textDecoration: "none",
              cursor: "pointer",
              transition: "color 0.2s",
            }}
          >
            Ask
          </button>
        </div>
      </div>

      {/* Evidence Inspector / Sources */}
      <aside className="flex flex-col border-l overflow-y-auto" style={{ borderColor: "var(--line)", background: "var(--surface)" }}>
        <div
          className="flex items-center justify-between gap-3 h-14 px-4 border-b"
          style={{ borderColor: "var(--line)" }}
        >
          <span
            className="uppercase tracking-[0.08em] text-xs"
            style={{
              color: "var(--ink-80)",
              fontFamily: "ui-monospace, Menlo, Consolas, monospace",
            }}
          >
            Sources · {sources.length}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto">
          <div className="p-4">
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
              className="w-full border border-dashed rounded-lg p-4 flex flex-col items-center justify-center gap-2 cursor-pointer transition-colors"
              style={{
                borderColor: "var(--line)",
                background: "var(--paper)",
              }}
            >
              <span className="text-sm font-medium" style={{ color: "var(--ink)" }}>
                {uploading ? "Uploading..." : "Upload PDF"}
              </span>
            </button>

            {uploadError && (
              <p
                className="mt-2 text-xs rounded px-3 py-2 border"
                style={{
                  color: "var(--danger)",
                  background: "#FEF2F2",
                  borderColor: "#FECACA",
                }}
              >
                {uploadError}
              </p>
            )}
          </div>

          <ul className="flex flex-col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {sources.map((src) => {
              const prog = progressMap[src.id];
              const isProcessing = src.status === "pending" || src.status === "processing";
              return (
                <li
                  key={src.id}
                  className="flex flex-col gap-2 px-4 py-3.5 border-b text-sm leading-[1.45]"
                  style={{ borderColor: "var(--line)", color: "var(--ink-80)" }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="flex-1 font-medium" style={{ color: "var(--ink)" }}>
                      {src.title}
                    </span>
                    {!isProcessing && (
                      <button
                        type="button"
                        onClick={() => handleDeleteSource(src.id)}
                        disabled={deletingId === src.id}
                        className="text-xs cursor-pointer bg-transparent border-0 p-0"
                        style={{ color: "var(--ink-80)" }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                  {isProcessing && prog ? (
                    <div>
                      <div className="text-xs mb-1">
                        {prog.stage} · {prog.progress_percent}%
                      </div>
                      <div className="w-full h-1 rounded overflow-hidden" style={{ background: "var(--line)" }}>
                        <div
                          className="h-full transition-all"
                          style={{
                            background: "var(--ink)",
                            width: `${prog.progress_percent}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      {src.status === "indexed" ? (
                        <span
                          className="inline-flex items-center h-6 px-2.5 rounded-3xl uppercase tracking-[0.06em] border"
                          style={{
                            background: "var(--olive)",
                            color: "var(--paper)",
                            borderColor: "var(--olive)",
                            fontSize: "14px",
                            fontFamily: "ui-monospace, Menlo, Consolas, monospace",
                          }}
                        >
                          Indexed
                        </span>
                      ) : (
                        <span className="text-xs" style={{ color: "var(--ink-80)" }}>
                          {src.status}
                        </span>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </aside>
    </div>
  );
}
