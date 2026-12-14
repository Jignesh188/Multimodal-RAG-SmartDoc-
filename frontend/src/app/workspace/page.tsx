"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Image as ImageIcon, MessageSquare, RefreshCw } from "lucide-react";
import { authHeaders, clearAuth, getToken, logoutSession } from "@/lib/auth";
import type {
  ChatMessageItem,
  ChatSessionItem,
  ChatTurn,
  GalleryDocumentGroup,
  GalleryImageItem,
  IngestionProgress,
  PageEvidenceItem,
  RetrievedChunk,
  SourceItem,
  UserProfile,
  WorkspaceItem,
} from "@/types";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

const THINKING_STATES = [
  "Analyzing your question...",
  "Searching through documents...",
  "Processing information...",
  "Formulating response...",
  "Reviewing sources...",
];

interface ChatUploadCard {
  localId: string;
  filename: string;
  sourceId?: string;
  uploadStatus: "queued" | "uploading" | "uploaded" | "error";
  error?: string;
}

interface QueuedUpload {
  localId: string;
  file: File;
}

interface EvidenceViewerState {
  chunk: RetrievedChunk;
  citationIndex: number;
}

function AuthenticatedImage({
  src,
  alt,
  className = "",
  style,
}: {
  src: string;
  alt: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setFailed(false);
    setObjectUrl(null);

    fetch(`${API_URL}${src}`, { headers: authHeaders() })
      .then((res) => {
        if (!res.ok) throw new Error("Image fetch failed");
        return res.blob();
      })
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      })
      .catch(() => {
        if (active) setFailed(true);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [src]);

  if (failed) {
    return (
      <div
        className="rounded-lg border px-3 py-4 text-xs text-center"
        style={{ borderColor: "var(--line)", color: "var(--ink-80)", background: "var(--paper)" }}
      >
        Image preview unavailable
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div
        className="rounded-lg border animate-pulse flex items-center justify-center text-xs h-28"
        style={{ borderColor: "var(--line)", color: "var(--ink-80)", background: "var(--paper)" }}
      >
        Loading image...
      </div>
    );
  }

  return <img src={objectUrl} alt={alt} className={className} style={style} />;
}

function cleanSourceText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n/g, "\n")
    // Convert markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    // Remove markdown table separator rows (e.g. | --- | --- |)
    .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/gm, "")
    // Convert table pipe rows to readable inline separators
    .replace(/^\s*\|(.+)\|\s*$/gm, (_, row: string) =>
      row
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean)
        .join(" · ")
    )
    // Strip markdown heading markers and blockquotes
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    // Strip bullet markers at line start
    .replace(/^\s*[-*+]\s+/gm, "• ")
    // Strip bold/italic/underline/code markers
    .replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,;:!?]|$)/g, "$1$2")
    .replace(/(^|\s)_([^_\n]+)_(?=\s|[.,;:!?]|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    // Remove stray markdown symbols & unnecessary backslashes
    .replace(/\*\*|__/g, "")
    .replace(/\\([*_#\[\]()~`>|])/g, "$1")
    .replace(/\s*\\\s*/g, " ")
    // Join hyphenated PDF line breaks
    .replace(/-\n([a-z])/g, "$1")
    // Normalize whitespace while preserving paragraph breaks
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function normalizeAiMarkdown(raw: string, maxCitationCount: number): string {
  if (!raw) return "";
  let text = raw
    // Normalize full-width citation brackets like 【1】 or 【1, 3】
    .replace(/【(\d+(?:\s*,\s*\d+)*)】/g, (_, nums: string) =>
      nums
        .split(",")
        .map((n) => `[${n.trim()}]`)
        .join(" ")
    )
    // Expand comma-separated numeric citations like [1, 2] -> [1] [2]
    .replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, nums: string) =>
      nums
        .split(",")
        .map((n) => `[${n.trim()}]`)
        .join(" ")
    )
    // Unescape accidental markdown escapes
    .replace(/\\([*_#])/g, "$1")
    // Fix spaces inside bold/underline markers like ** text ** -> **text**
    .replace(/\*\*\s+([^\n*]+?)\s+\*\*/g, "**$1**")
    .replace(/__\s+([^\n_]+?)\s+__/g, "__$1__");

  if (maxCitationCount > 0) {
    text = text.replace(/\[(\d+)\](?!\()/g, (match, numStr: string) => {
      const n = Number(numStr);
      if (n >= 1 && n <= maxCitationCount) {
        return `[${n}](#cite-${n})`;
      }
      return match;
    });
  }
  return text;
}

function groupSessionsByDate(sessions: ChatSessionItem[]): { label: string; items: ChatSessionItem[] }[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86400000;
  const startOfLast7Days = startOfToday - 7 * 86400000;

  const groups: Record<string, ChatSessionItem[]> = {
    Today: [],
    Yesterday: [],
    "Previous 7 Days": [],
    Older: [],
  };

  for (const s of sessions) {
    const ts = new Date(s.updated_at || s.created_at).getTime();
    if (ts >= startOfToday) groups.Today.push(s);
    else if (ts >= startOfYesterday) groups.Yesterday.push(s);
    else if (ts >= startOfLast7Days) groups["Previous 7 Days"].push(s);
    else groups.Older.push(s);
  }

  return Object.entries(groups)
    .filter(([, items]) => items.length > 0)
    .map(([label, items]) => ({ label, items }));
}

export default function WorkspacePage() {
  const router = useRouter();
  const [user, setUser] = useState<UserProfile | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceItem | null>(null);
  const [authChecking, setAuthChecking] = useState(true);

  const [sources, setSources] = useState<SourceItem[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, IngestionProgress>>({});
  const [uploadQueue, setUploadQueue] = useState<QueuedUpload[]>([]);
  const [chatUploads, setChatUploads] = useState<ChatUploadCard[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [question, setQuestion] = useState("");
  const [topK] = useState(6);
  const [responseLang] = useState("auto");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [asking, setAsking] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [showSourcePanel, setShowSourcePanel] = useState(false);
  const [thinkingState, setThinkingState] = useState(0);

  // Chat history (synced with MongoDB)
  const [chatSessions, setChatSessions] = useState<ChatSessionItem[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({});
  const [evidenceViewer, setEvidenceViewer] = useState<EvidenceViewerState | null>(null);
  const [pageEvidence, setPageEvidence] = useState<PageEvidenceItem[]>([]);
  const [loadingPageEvidence, setLoadingPageEvidence] = useState(false);

  // Sidebar view & Extracted Images Gallery
  const [activeView, setActiveView] = useState<"chat" | "images">("chat");
  const [galleryGroups, setGalleryGroups] = useState<GalleryDocumentGroup[]>([]);
  const [loadingGallery, setLoadingGallery] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ item: GalleryImageItem; indexInDoc: number } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);

  const handleLogout = useCallback(async () => {
    activeStreamIdRef.current = null;
    await logoutSession();
    router.replace("/login");
  }, [router]);

  const fetchSessions = useCallback(async () => {
    if (!workspace) return;
    try {
      const res = await fetch(`${API_URL}/api/v1/chat/sessions?workspace_id=${workspace.id}`, {
        headers: authHeaders(),
      });
      if (res.status === 401 || res.status === 403) {
        await handleLogout();
        return;
      }
      if (res.ok) {
        const data: ChatSessionItem[] = await res.json();
        setChatSessions(data);
      }
    } catch {
      // Backend unreachable
    }
  }, [workspace, handleLogout]);

  const handleNewChat = useCallback(() => {
    activeStreamIdRef.current = null;
    setActiveView("chat");
    setTurns([]);
    setSessionId(null);
    setQuestion("");
    setIsSidebarOpen(false);
  }, []);

  const loadSession = useCallback(async (session: ChatSessionItem) => {
    activeStreamIdRef.current = null;
    setActiveView("chat");
    setSessionId(session.id);
    setIsSidebarOpen(false);
    setLoadingMessages(true);
    try {
      const res = await fetch(`${API_URL}/api/v1/chat/sessions/${session.id}/messages`, {
        headers: authHeaders(),
      });
      if (res.status === 401 || res.status === 403) {
        await handleLogout();
        return;
      }
      if (res.ok) {
        const msgs: ChatMessageItem[] = await res.json();
        setTurns(
          msgs.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            retrieved_chunks: m.retrieved_chunks,
            citations: m.citations,
            model_used: m.model_used,
            latency_ms: m.latency_ms,
            isLoading: false,
            isStreaming: false,
          }))
        );
      }
    } finally {
      setLoadingMessages(false);
    }
  }, [handleLogout]);

  const openEvidenceViewer = useCallback(
    async (chunk: RetrievedChunk, citationIndex: number) => {
      setEvidenceViewer({ chunk, citationIndex });
      setPageEvidence([]);
      if (!chunk.source_id || !chunk.page_number) return;

      setLoadingPageEvidence(true);
      try {
        const res = await fetch(
          `${API_URL}/api/v1/sources/${chunk.source_id}/pages/${chunk.page_number}/evidence`,
          { headers: authHeaders() }
        );
        if (res.ok) {
          const items: PageEvidenceItem[] = await res.json();
          setPageEvidence(items);
        }
      } catch {
        // Fallback to chunk's own content if page fetch fails
      } finally {
        setLoadingPageEvidence(false);
      }
    },
    []
  );

  const fetchGallery = useCallback(async () => {
    if (!workspace) return;
    setLoadingGallery(true);
    try {
      const res = await fetch(
        `${API_URL}/api/v1/sources/images/gallery?workspace_id=${workspace.id}`,
        { headers: authHeaders() }
      );
      if (res.status === 401 || res.status === 403) {
        await handleLogout();
        return;
      }
      if (res.ok) {
        const data: GalleryDocumentGroup[] = await res.json();
        setGalleryGroups(data);
      }
    } catch {
      // Backend unreachable
    } finally {
      setLoadingGallery(false);
    }
  }, [workspace, handleLogout]);

  const openImagesView = useCallback(() => {
    setActiveView("images");
    setIsSidebarOpen(false);
    fetchGallery();
  }, [fetchGallery]);

  const handleDeleteSession = useCallback(async (targetId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const res = await fetch(`${API_URL}/api/v1/chat/sessions/${targetId}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (res.status === 401 || res.status === 403) {
        await handleLogout();
        return;
      }
      if (res.ok) {
        setChatSessions((prev) => prev.filter((s) => s.id !== targetId));
        if (sessionId === targetId) {
          activeStreamIdRef.current = null;
          setSessionId(null);
          setTurns([]);
        }
      }
    } catch {
      // Ignore network errors
    }
  }, [sessionId, handleLogout]);

  useEffect(() => {
    if (!asking) return;
    const interval = setInterval(() => {
      setThinkingState((prev) => (prev + 1) % THINKING_STATES.length);
    }, 2000);
    return () => clearInterval(interval);
  }, [asking]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`;
    }
  }, [question]);

  useEffect(() => {
    const token = getToken();
    if (!token) {
      router.replace("/login");
      return;
    }

    const init = async () => {
      try {
        const meRes = await fetch(`${API_URL}/api/v1/auth/me`, {
          headers: authHeaders(),
        });
        if (!meRes.ok) {
          clearAuth();
          router.replace("/login");
          return;
        }
        const meData: UserProfile = await meRes.json();
        setUser(meData);

        const wsRes = await fetch(`${API_URL}/api/v1/workspaces`, {
          headers: authHeaders(),
        });
        if (wsRes.status === 401 || wsRes.status === 403) {
          clearAuth();
          router.replace("/login");
          return;
        }
        if (wsRes.ok) {
          const list: WorkspaceItem[] = await wsRes.json();
          if (list.length > 0) setWorkspace(list[0]);
        }
        setAuthChecking(false);
      } catch {
        clearAuth();
        router.replace("/login");
      }
    };

    init();
  }, [router]);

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
    fetchSessions();
  }, [fetchSources, fetchSessions]);

  const hasActiveSources = sources.some(
    (s) => s.status === "pending" || s.status === "processing"
  );

  useEffect(() => {
    if (!hasActiveSources) return;
    const poll = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchSources();
    };
    const timer = setInterval(poll, 1500);
    const onVis = () => {
      if (!document.hidden) fetchSources();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [hasActiveSources, fetchSources]);

  useEffect(() => {
    if (turns.length > 0 && chatEndRef.current) {
      chatEndRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [turns]);

  const processUploadQueue = useCallback(async () => {
    if (!workspace || uploadingCount >= 3 || uploadQueue.length === 0) return;

    const item = uploadQueue[0];
    setUploadQueue((prev) => prev.slice(1));
    setUploadingCount((prev) => prev + 1);
    setChatUploads((prev) =>
      prev.map((c) => (c.localId === item.localId ? { ...c, uploadStatus: "uploading" } : c))
    );

    try {
      const form = new FormData();
      form.append("workspace_id", workspace.id);
      form.append("file", item.file);

      const res = await fetch(`${API_URL}/api/v1/sources/upload`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
      if (res.status === 401 || res.status === 403) {
        await handleLogout();
        return;
      }
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || "Upload failed");
      }
      const uploadedSource: SourceItem | undefined = body.source;
      const initialJob: IngestionProgress | null = body.job ?? null;
      if (uploadedSource) {
        setChatUploads((prev) =>
          prev.map((c) =>
            c.localId === item.localId
              ? { ...c, uploadStatus: "uploaded", sourceId: uploadedSource.id }
              : c
          )
        );
        if (initialJob) {
          setProgressMap((prev) => ({ ...prev, [uploadedSource.id]: initialJob }));
        }
      }
      await fetchSources();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upload failed";
      setUploadError(msg);
      setChatUploads((prev) =>
        prev.map((c) =>
          c.localId === item.localId ? { ...c, uploadStatus: "error", error: msg } : c
        )
      );
    } finally {
      setUploadingCount((prev) => prev - 1);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }, [workspace, uploadQueue, uploadingCount, handleLogout, fetchSources]);

  useEffect(() => {
    processUploadQueue();
  }, [uploadQueue, uploadingCount, processUploadQueue]);

  const enqueuePdfFiles = useCallback((files: File[]) => {
    const newItems: QueuedUpload[] = files.map((file, idx) => ({
      localId: `upl_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      file,
    }));
    setChatUploads((prev) => [
      ...prev,
      ...newItems.map((i) => ({
        localId: i.localId,
        filename: i.file.name,
        uploadStatus: "queued" as const,
      })),
    ]);
    setUploadQueue((prev) => [...prev, ...newItems]);
  }, []);

  const handleFileUpload = useCallback((files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadError(null);
    const allFiles = Array.from(files);
    const pdfFiles = allFiles.filter(
      (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
    );
    if (pdfFiles.length < allFiles.length) {
      const errMsg = "Only PDF files are supported.";
      setUploadError(errMsg);
      setChatUploads((prev) => [
        ...prev,
        {
          localId: `err_${Date.now()}`,
          filename: allFiles.find((f) => !pdfFiles.includes(f))?.name || "Unsupported file",
          uploadStatus: "error",
          error: errMsg,
        },
      ]);
    }
    if (pdfFiles.length > 0) {
      enqueuePdfFiles(pdfFiles);
    }
  }, [enqueuePdfFiles]);

  // Handle paste
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file && (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"))) {
            files.push(file);
          }
        }
      }

      if (files.length > 0) {
        setUploadError(null);
        enqueuePdfFiles(files);
        e.preventDefault();
      }
    };

    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [enqueuePdfFiles]);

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
      setChatUploads((prev) => prev.filter((c) => c.sourceId !== sourceId));
      setGalleryGroups((prev) => prev.filter((g) => g.source_id !== sourceId));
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

  const handleAsk = useCallback(async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || asking || !workspace) return;

    setAsking(true);
    setQuestion("");
    setThinkingState(0);
    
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
      if (res.status === 401 || res.status === 403) {
        await handleLogout();
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Query failed");
      setSessionId(data.session_id);
      fetchSessions();
      
      // Simulate streaming effect by revealing text gradually
      const fullContent: string = data.assistant_message.content || "";
      const words = fullContent.split(" ");
      const targetId: string = data.assistant_message.id;
      activeStreamIdRef.current = targetId;
      let currentText = "";

      setTurns((prev) =>
        prev.map((t) =>
          t.id === loadingTurn.id
            ? {
                id: targetId,
                role: "assistant",
                content: "",
                retrieved_chunks: data.assistant_message.retrieved_chunks,
                citations: data.assistant_message.citations,
                model_used: data.assistant_message.model_used,
                latency_ms: data.assistant_message.latency_ms,
                isLoading: false,
                isStreaming: true,
              }
            : t
        )
      );

      for (let i = 0; i < words.length; i++) {
        if (activeStreamIdRef.current !== targetId) break;
        currentText += (i > 0 ? " " : "") + words[i];
        const snapshot = currentText;
        setTurns((prev) =>
          prev.map((t) => (t.id === targetId ? { ...t, content: snapshot } : t))
        );
        await new Promise((resolve) => setTimeout(resolve, words[i].length > 8 ? 50 : 30));
      }

      if (activeStreamIdRef.current === targetId) {
        activeStreamIdRef.current = null;
        setTurns((prev) =>
          prev.map((t) =>
            t.id === targetId ? { ...t, content: fullContent, isStreaming: false } : t
          )
        );
      }

    } catch (err) {
      activeStreamIdRef.current = null;
      setTurns((prev) =>
        prev.map((t) =>
          t.id === loadingTurn.id
            ? {
                id: `err_${Date.now()}`,
                role: "assistant",
                content: `Error: ${err instanceof Error ? err.message : "Query failed"}`,
                isLoading: false,
              }
            : t
        )
      );
    } finally {
      setAsking(false);
    }
  }, [question, asking, workspace, sessionId, topK, responseLang, handleLogout, fetchSessions]);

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
    <div className="flex h-[100dvh] w-full overflow-hidden" style={{ background: "var(--paper)" }}>
      {isSidebarOpen && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 z-40 lg:hidden"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`
          fixed lg:relative z-50 lg:z-0
          w-[260px] h-full flex flex-col
          transition-transform duration-300 ease-in-out
          ${isSidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}
        `}
        style={{
          background: "var(--surface)",
          borderRight: "1px solid var(--line)",
        }}
      >
        <div className="flex items-center justify-between p-3 border-b" style={{ borderColor: "var(--line)" }}>
          <Link href="/" className="flex items-center gap-2 no-underline" style={{ color: "var(--ink)" }}>
            <span
              className="w-5 h-6 flex-shrink-0"
              style={{
                background: "var(--accent)",
                clipPath: "polygon(0 0, 62% 0, 100% 32%, 100% 100%, 0 100%)",
              }}
            />
            <span className="font-semibold text-lg tracking-tight">smartdoc</span>
          </Link>
          <button
            type="button"
            onClick={() => setIsSidebarOpen(false)}
            className="lg:hidden p-1 text-2xl leading-none cursor-pointer"
            style={{ color: "var(--ink-80)" }}
          >
            ×
          </button>
        </div>

        <div className="p-3 space-y-2">
          <button
            type="button"
            onClick={handleNewChat}
            className="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg transition-colors cursor-pointer"
            style={{
              border: "1px solid var(--line)",
              background: "transparent",
              color: "var(--ink)",
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 5v14M5 12h14" />
            </svg>
            <span className="text-sm font-medium">New chat</span>
          </button>

          <div className="grid grid-cols-2 gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => {
                setActiveView("chat");
                setIsSidebarOpen(false);
              }}
              className="flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer border"
              style={{
                background: activeView === "chat" ? "var(--paper)" : "transparent",
                borderColor: activeView === "chat" ? "var(--line)" : "transparent",
                color: "var(--ink)",
              }}
            >
              <MessageSquare className="w-3.5 h-3.5" />
              Chats
            </button>
            <button
              type="button"
              onClick={openImagesView}
              className="flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer border"
              style={{
                background: activeView === "images" ? "var(--paper)" : "transparent",
                borderColor: activeView === "images" ? "var(--line)" : "transparent",
                color: "var(--ink)",
              }}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              Images
            </button>
          </div>
        </div>

        {/* Chat History */}
        <div className="flex-1 overflow-y-auto px-3 pb-3">
          {chatSessions.length === 0 ? (
            <div className="text-xs px-2 py-2" style={{ color: "var(--ink-80)" }}>
              No conversations yet.
            </div>
          ) : (
            <div className="space-y-4">
              {groupSessionsByDate(chatSessions).map((group) => (
                <div key={group.label}>
                  <div
                    className="text-xs uppercase tracking-wider mb-1.5 px-2"
                    style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}
                  >
                    {group.label}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map((session) => (
                      <div
                        key={session.id}
                        className="group relative flex items-center rounded-lg transition-colors"
                        style={{
                          background: session.id === sessionId ? "var(--paper)" : "transparent",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => loadSession(session)}
                          className="flex-1 min-w-0 text-left px-3 py-2 text-sm cursor-pointer"
                          style={{ color: "var(--ink)" }}
                          title={session.title}
                        >
                          <div className="truncate pr-5">{session.title}</div>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteSession(session.id, e)}
                          className="opacity-0 group-hover:opacity-100 p-1.5 mr-1 rounded transition-opacity cursor-pointer"
                          style={{ color: "var(--ink-80)" }}
                          title="Delete conversation"
                          aria-label="Delete conversation"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                          </svg>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="p-3 border-t" style={{ borderColor: "var(--line)" }}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
                style={{ background: "var(--accent)", color: "var(--paper)" }}
              >
                {user?.full_name?.charAt(0).toUpperCase() || "U"}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium truncate" style={{ color: "var(--ink)" }}>
                  {user?.full_name || "User"}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="p-1.5 rounded hover:bg-opacity-50 transition-colors cursor-pointer"
              style={{ color: "var(--ink-80)" }}
              title="Sign out"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
              </svg>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden relative">
        <div className="lg:hidden flex items-center justify-between gap-3 px-4 py-3 border-b" style={{ borderColor: "var(--line)" }}>
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setIsSidebarOpen(true)}
              className="p-1.5 -ml-1.5 rounded-lg cursor-pointer"
              style={{ color: "var(--ink)" }}
              aria-label="Open menu"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M3 12h18M3 6h18M3 18h18" />
              </svg>
            </button>
            <span className="font-medium text-sm truncate" style={{ color: "var(--ink)" }}>
              {activeView === "images" ? "Extracted Images" : "Chat"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowSourcePanel(true)}
            className="text-xs px-2.5 py-1 rounded-full border cursor-pointer flex-shrink-0"
            style={{
              borderColor: "var(--line)",
              color: "var(--ink)",
              fontFamily: "var(--mono)",
            }}
          >
            PDFs ({sources.length})
          </button>
        </div>

        {activeView === "images" ? (
          <div className="flex-1 overflow-y-auto">
            <div className="max-w-5xl mx-auto w-full px-4 sm:px-6 py-6 space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b" style={{ borderColor: "var(--line)" }}>
                <div>
                  <h1 className="text-xl font-medium" style={{ color: "var(--ink)" }}>
                    Extracted Images
                  </h1>
                  <p className="text-xs mt-1" style={{ color: "var(--ink-80)" }}>
                    Figures, charts, and diagrams extracted from your uploaded PDFs, organized by document and page.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={fetchGallery}
                  disabled={loadingGallery}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs cursor-pointer disabled:opacity-50"
                  style={{
                    background: "var(--surface)",
                    borderColor: "var(--line)",
                    color: "var(--ink)",
                    fontFamily: "var(--mono)",
                  }}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingGallery ? "animate-spin" : ""}`} />
                  Refresh
                </button>
              </div>

              {loadingGallery && galleryGroups.length === 0 ? (
                <div className="py-16 text-center text-sm" style={{ color: "var(--ink-80)" }}>
                  Loading extracted images...
                </div>
              ) : galleryGroups.length === 0 ? (
                <div
                  className="rounded-2xl border p-8 sm:p-12 text-center space-y-3"
                  style={{ background: "var(--surface)", borderColor: "var(--line)" }}
                >
                  <div
                    className="w-12 h-12 rounded-full mx-auto flex items-center justify-center border"
                    style={{ background: "var(--paper)", borderColor: "var(--line)", color: "var(--ink-80)" }}
                  >
                    <ImageIcon className="w-5 h-5" />
                  </div>
                  <h2 className="text-base font-medium" style={{ color: "var(--ink)" }}>
                    No extracted images yet
                  </h2>
                  <p className="text-xs max-w-md mx-auto" style={{ color: "var(--ink-80)" }}>
                    Upload PDFs containing figures, charts, or scanned pages and they will appear here organized by document and page.
                  </p>
                </div>
              ) : (
                <div className="space-y-8">
                  {galleryGroups.map((group) => (
                    <section key={group.source_id} className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-sm font-semibold truncate" style={{ color: "var(--ink)" }}>
                          Document: {group.source_title}
                        </h2>
                        <span
                          className="text-xs px-2.5 py-0.5 rounded-full border"
                          style={{
                            background: "var(--surface)",
                            borderColor: "var(--line)",
                            color: "var(--ink-80)",
                            fontFamily: "var(--mono)",
                          }}
                        >
                          {group.images.length} {group.images.length === 1 ? "image" : "images"}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                        {group.images.map((img, idx) => (
                          <button
                            key={img.parent_id}
                            type="button"
                            onClick={() => setLightboxImage({ item: img, indexInDoc: idx + 1 })}
                            className="text-left rounded-xl border overflow-hidden transition-shadow hover:shadow-md cursor-pointer flex flex-col"
                            style={{
                              background: "var(--surface)",
                              borderColor: "var(--line)",
                            }}
                          >
                            <div className="w-full h-44 bg-white border-b flex items-center justify-center p-2" style={{ borderColor: "var(--line)" }}>
                              <AuthenticatedImage
                                src={img.image_url}
                                alt={`${group.source_title} Page ${img.page_number ?? "?"} Extracted Image ${idx + 1}`}
                                className="max-w-full max-h-full object-contain"
                              />
                            </div>
                            <div className="p-3 space-y-1">
                              <div
                                className="text-xs font-medium"
                                style={{ color: "var(--accent-text)", fontFamily: "var(--mono)" }}
                              >
                                Page {img.page_number ?? "?"} – Extracted Image {idx + 1}
                              </div>
                              {img.caption && (
                                <p className="text-xs line-clamp-2 leading-relaxed" style={{ color: "var(--ink-80)" }}>
                                  {cleanSourceText(img.caption)}
                                </p>
                              )}
                            </div>
                          </button>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
        <>
        {/* Chat Messages */}
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-3xl mx-auto w-full px-3 sm:px-4 py-4 sm:py-6">
            {loadingMessages ? (
              <div className="flex items-center justify-center min-h-[60vh] text-sm" style={{ color: "var(--ink-80)" }}>
                Loading conversation...
              </div>
            ) : turns.length === 0 ? (
              <div className="flex flex-col items-center justify-center min-h-[60vh] text-center">
                <div
                  className="w-12 h-12 rounded-full flex items-center justify-center mb-4"
                  style={{ background: "var(--surface)", border: "1px solid var(--line)" }}
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                </div>
                <h2 className="text-xl font-medium mb-2" style={{ color: "var(--ink)" }}>
                  How can I help you today?
                </h2>
                <p className="text-sm max-w-md" style={{ color: "var(--ink-80)" }}>
                  Upload PDFs and ask questions about your documents.
                </p>
              </div>
            ) : (
              <div className="space-y-6">
                {turns.map((turn) => (
                  <div key={turn.id} className="flex gap-4">
                    {turn.role === "assistant" && (
                      <div
                        className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
                        style={{ background: "var(--accent)", color: "var(--paper)" }}
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
                        </svg>
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      {turn.role === "user" ? (
                        <div className="flex justify-end">
                          <div
                            className="inline-block px-4 py-2.5 rounded-2xl max-w-[85%]"
                            style={{
                              background: "var(--accent-text)",
                              color: "var(--paper)",
                            }}
                          >
                            <div className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                              {turn.content}
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          <div className="text-sm leading-relaxed prose prose-sm max-w-none" style={{ color: "var(--ink)" }}>
                            {turn.isLoading ? (
                              <div className="flex items-center gap-3" style={{ color: "var(--ink-80)" }}>
                                <span className="flex gap-1">
                                  <span className="inline-block w-2 h-2 rounded-full animate-pulse" style={{ background: "var(--accent)", animationDelay: "0ms" }} />
                                  <span className="inline-block w-2 h-2 rounded-full animate-pulse" style={{ background: "var(--accent)", animationDelay: "200ms" }} />
                                  <span className="inline-block w-2 h-2 rounded-full animate-pulse" style={{ background: "var(--accent)", animationDelay: "400ms" }} />
                                </span>
                                <span>{THINKING_STATES[thinkingState]}</span>
                              </div>
                            ) : (
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={{
                                  table: ({ node, ...props }) => (
                                    <div className="overflow-x-auto my-4">
                                      <table className="min-w-full border-collapse" style={{ borderColor: "var(--line)" }} {...props} />
                                    </div>
                                  ),
                                  thead: ({ node, ...props }) => (
                                    <thead style={{ background: "var(--surface)", borderBottom: "2px solid var(--line)" }} {...props} />
                                  ),
                                  th: ({ node, ...props }) => (
                                    <th className="px-4 py-2 text-left font-medium" style={{ borderColor: "var(--line)", border: "1px solid" }} {...props} />
                                  ),
                                  td: ({ node, ...props }) => (
                                    <td className="px-4 py-2" style={{ borderColor: "var(--line)", border: "1px solid" }} {...props} />
                                  ),
                                  tr: ({ node, ...props }) => (
                                    <tr style={{ borderColor: "var(--line)" }} {...props} />
                                  ),
                                  code: ({ className, children, ...props }) => {
                                    const isBlock =
                                      /language-(\w+)/.test(className || "") ||
                                      String(children).includes("\n");
                                    return !isBlock ? (
                                      <code className="px-1.5 py-0.5 rounded text-xs" style={{ background: "var(--surface)", color: "var(--accent-text)", fontFamily: "var(--mono)" }} {...props}>
                                        {children}
                                      </code>
                                    ) : (
                                      <code className="block px-4 py-3 rounded-lg text-xs overflow-x-auto" style={{ background: "var(--surface)", fontFamily: "var(--mono)" }} {...props}>
                                        {children}
                                      </code>
                                    );
                                  },
                                  pre: ({ node, ...props }) => (
                                    <pre className="my-3 overflow-x-auto" {...props} />
                                  ),
                                  p: ({ node, ...props }) => (
                                    <p className="my-2" {...props} />
                                  ),
                                  ul: ({ node, ...props }) => (
                                    <ul className="my-2 ml-4 list-disc" {...props} />
                                  ),
                                  ol: ({ node, ...props }) => (
                                    <ol className="my-2 ml-4 list-decimal" {...props} />
                                  ),
                                  li: ({ node, ...props }) => (
                                    <li className="my-1" {...props} />
                                  ),
                                  h1: ({ node, ...props }) => (
                                    <h1 className="text-xl font-bold my-3" {...props} />
                                  ),
                                  h2: ({ node, ...props }) => (
                                    <h2 className="text-lg font-bold my-2" {...props} />
                                  ),
                                  h3: ({ node, ...props }) => (
                                    <h3 className="text-base font-bold my-2" {...props} />
                                  ),
                                  h4: ({ node, ...props }) => (
                                    <h4 className="text-sm font-semibold my-2" {...props} />
                                  ),
                                  strong: ({ node, ...props }) => (
                                    <strong className="font-semibold" style={{ color: "var(--ink)" }} {...props} />
                                  ),
                                  blockquote: ({ node, ...props }) => (
                                    <blockquote className="border-l-4 pl-4 my-3 italic" style={{ borderColor: "var(--accent)" }} {...props} />
                                  ),
                                  a: ({ href, children, ...props }) => {
                                    if (href?.startsWith("#cite-")) {
                                      const citeNum = Number(href.replace("#cite-", ""));
                                      const citedChunk = turn.retrieved_chunks?.[citeNum - 1];
                                      if (citedChunk) {
                                        return (
                                          <span className="relative inline-block group mx-0.5 align-baseline">
                                            <button
                                              type="button"
                                              onClick={() => openEvidenceViewer(citedChunk, citeNum)}
                                              className="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-medium leading-none border transition-colors cursor-pointer"
                                              style={{
                                                background: "var(--surface)",
                                                borderColor: "var(--line)",
                                                color: "var(--accent-text)",
                                                fontFamily: "var(--mono)",
                                              }}
                                              title={`${citedChunk.source_title} · Page ${citedChunk.page_number ?? "?"}`}
                                            >
                                              {citeNum}
                                            </button>
                                            <span
                                              className="hidden md:group-hover:block absolute left-0 bottom-full mb-1.5 z-30 w-64 max-w-[calc(100vw-2rem)] rounded-xl border p-2.5 shadow-md text-xs pointer-events-none"
                                              style={{
                                                background: "var(--surface)",
                                                borderColor: "var(--line)",
                                                color: "var(--ink)",
                                              }}
                                            >
                                              <span className="flex items-center justify-between gap-2 mb-1" style={{ fontFamily: "var(--mono)" }}>
                                                <span className="font-semibold truncate" style={{ color: "var(--accent-text)" }}>
                                                  [{citeNum}] {citedChunk.source_title}
                                                </span>
                                                <span className="flex-shrink-0" style={{ color: "var(--ink-80)" }}>
                                                  p.{citedChunk.page_number ?? "?"}
                                                </span>
                                              </span>
                                              <span className="block line-clamp-3 leading-snug" style={{ color: "var(--ink-80)" }}>
                                                {cleanSourceText(citedChunk.content_preview)}
                                              </span>
                                            </span>
                                          </span>
                                        );
                                      }
                                    }
                                    return (
                                      <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="underline"
                                        style={{ color: "var(--accent-text)" }}
                                        {...props}
                                      >
                                        {children}
                                      </a>
                                    );
                                  },
                                }}
                              >
                                {normalizeAiMarkdown(turn.content || "", turn.retrieved_chunks?.length || 0)}
                              </ReactMarkdown>
                            )}
                          </div>
                          {!turn.isLoading && turn.retrieved_chunks && turn.retrieved_chunks.length > 0 && (
                            <div className="space-y-2.5">
                              <div className="flex flex-wrap items-center gap-2 text-xs" style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedEvidence((prev) => ({
                                      ...prev,
                                      [turn.id]: prev[turn.id] === false ? true : false,
                                    }))
                                  }
                                  className="underline hover:no-underline cursor-pointer"
                                >
                                  {expandedEvidence[turn.id] === false
                                    ? `Show top ${Math.min(3, turn.retrieved_chunks.length)} sources`
                                    : "Hide evidence"}
                                </button>
                                <span>·</span>
                                <button
                                  type="button"
                                  onClick={() => setShowSourcePanel(true)}
                                  className="underline hover:no-underline cursor-pointer"
                                >
                                  Manage PDFs ({sources.length})
                                </button>
                              </div>

                              {expandedEvidence[turn.id] !== false &&
                                turn.retrieved_chunks &&
                                turn.retrieved_chunks.length > 0 && (() => {
                                  const top3 = [...turn.retrieved_chunks]
                                    .sort((a, b) => b.score - a.score)
                                    .slice(0, 3);
                                  return (
                                    <div className="pt-1">
                                      <div
                                        className="text-[11px] uppercase tracking-wider mb-2"
                                        style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}
                                      >
                                        Top {top3.length} Sources
                                      </div>
                                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                        {top3.map((chunk, rankIdx) => {
                                          const origIdx =
                                            turn.retrieved_chunks!.findIndex(
                                              (c) => c.parent_id === chunk.parent_id
                                            ) + 1 || rankIdx + 1;
                                          const bodyText = chunk.full_content || chunk.content_preview;
                                          return (
                                            <button
                                              key={`${turn.id}_${chunk.parent_id}_${rankIdx}`}
                                              type="button"
                                              onClick={() => openEvidenceViewer(chunk, origIdx)}
                                              className="text-left rounded-xl p-3 border transition-colors hover:shadow-sm cursor-pointer flex flex-col gap-2"
                                              style={{
                                                background: "var(--surface)",
                                                borderColor: "var(--line)",
                                                color: "var(--ink)",
                                              }}
                                            >
                                              <div className="flex items-center justify-between gap-2 w-full">
                                                <span
                                                  className="inline-flex items-center gap-1.5 text-xs font-semibold truncate"
                                                  style={{ color: "var(--ink)" }}
                                                  title={chunk.source_title}
                                                >
                                                  <span
                                                    className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] flex-shrink-0"
                                                    style={{
                                                      background: "var(--accent)",
                                                      color: "var(--paper)",
                                                      fontFamily: "var(--mono)",
                                                    }}
                                                  >
                                                    {origIdx}
                                                  </span>
                                                  <span className="truncate">{chunk.source_title}</span>
                                                </span>
                                              </div>

                                              <div
                                                className="flex items-center justify-between text-[11px]"
                                                style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}
                                              >
                                                <span>
                                                  Page {chunk.page_number ?? "?"} · {chunk.kind.toUpperCase()}
                                                </span>
                                                <span title="Vector cosine similarity score from retrieval">
                                                  Similarity {chunk.score.toFixed(2)}
                                                </span>
                                              </div>

                                              {chunk.kind === "image" && chunk.image_url ? (
                                                <div className="w-full overflow-hidden rounded-lg border" style={{ borderColor: "var(--line)" }}>
                                                  <AuthenticatedImage
                                                    src={chunk.image_url}
                                                    alt={`Source ${origIdx} from ${chunk.source_title} page ${chunk.page_number ?? "?"}`}
                                                    className="w-full h-24 object-contain bg-white"
                                                  />
                                                </div>
                                              ) : (
                                                <p
                                                  className="text-xs line-clamp-3 leading-relaxed"
                                                  style={{ color: "var(--ink-80)" }}
                                                >
                                                  {cleanSourceText(bodyText)}
                                                </p>
                                              )}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  );
                                })()}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    {turn.role === "user" && (
                      <div
                        className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
                        style={{ background: "var(--ink)", color: "var(--paper)" }}
                      >
                        {user?.full_name?.charAt(0).toUpperCase() || "U"}
                      </div>
                    )}
                  </div>
                ))}
                <div ref={chatEndRef} />
              </div>
            )}
          </div>
        </div>

        {/* Input Area */}
        <div style={{ background: "var(--paper)" }}>
          <div className="max-w-3xl mx-auto w-full px-3 sm:px-4 py-3 sm:py-4">
            {chatUploads.length > 0 && (
              <div className="mb-2.5 flex flex-wrap gap-2">
                {chatUploads.map((card) => {
                  const src = card.sourceId
                    ? sources.find((s) => s.id === card.sourceId)
                    : undefined;
                  const prog = card.sourceId ? progressMap[card.sourceId] : undefined;

                  const isError =
                    card.uploadStatus === "error" || src?.status === "failed";
                  const isReady = src?.status === "indexed";
                  const isUploading =
                    card.uploadStatus === "queued" || card.uploadStatus === "uploading";
                  const isProcessing =
                    !isError &&
                    !isReady &&
                    (isUploading ||
                      src?.status === "pending" ||
                      src?.status === "processing" ||
                      card.uploadStatus === "uploaded");

                  const percent = isUploading
                    ? 15
                    : prog?.progress_percent ?? (src?.status === "processing" ? 30 : 10);

                  let statusText = "Queued...";
                  if (card.uploadStatus === "uploading") statusText = "Uploading...";
                  else if (isError)
                    statusText = card.error || src?.error_message || "Failed";
                  else if (isReady)
                    statusText = `Indexed · ${src.chunk_count} chunks`;
                  else if (prog)
                    statusText = `${prog.stage.replace(/_/g, " ")} · ${prog.progress_percent}%`;
                  else if (card.uploadStatus === "uploaded") statusText = "Queued for indexing...";

                  return (
                    <div
                      key={card.localId}
                      className="relative flex items-center gap-2.5 rounded-xl border px-3 py-2 w-full sm:w-auto sm:min-w-[210px] sm:max-w-[270px]"
                      style={{
                        background: "var(--surface)",
                        borderColor: isError ? "var(--danger)" : "var(--line)",
                      }}
                    >
                      <div
                        className="w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0"
                        style={{
                          background: isError
                            ? "#FEF2F2"
                            : isReady
                              ? "var(--olive)"
                              : "var(--paper)",
                          color: isError
                            ? "var(--danger)"
                            : isReady
                              ? "var(--paper)"
                              : "var(--accent-text)",
                          border: isReady || isError ? "none" : "1px solid var(--line)",
                        }}
                      >
                        {isProcessing ? (
                          <svg
                            className="animate-spin"
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                          >
                            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                          </svg>
                        ) : isReady ? (
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                          >
                            <path d="M20 6L9 17l-5-5" />
                          </svg>
                        ) : (
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                          >
                            <circle cx="12" cy="12" r="10" />
                            <path d="M12 8v4M12 16h.01" />
                          </svg>
                        )}
                      </div>

                      <div className="flex-1 min-w-0">
                        <div
                          className="text-xs font-medium truncate"
                          style={{ color: "var(--ink)" }}
                          title={card.filename}
                        >
                          {card.filename}
                        </div>
                        <div
                          className="text-[11px] truncate"
                          style={{
                            color: isError
                              ? "var(--danger)"
                              : isReady
                                ? "var(--olive)"
                                : "var(--ink-80)",
                            fontFamily: "var(--mono)",
                          }}
                          title={statusText}
                        >
                          {statusText}
                        </div>
                        {isProcessing && (
                          <div
                            className="mt-1 w-full h-1 rounded-full overflow-hidden"
                            style={{ background: "var(--line)" }}
                          >
                            <div
                              className="h-full transition-all duration-300"
                              style={{
                                background: "var(--accent)",
                                width: `${percent}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          setChatUploads((prev) =>
                            prev.filter((c) => c.localId !== card.localId)
                          )
                        }
                        className="p-0.5 rounded opacity-60 hover:opacity-100 cursor-pointer flex-shrink-0"
                        style={{ color: "var(--ink-80)" }}
                        title="Dismiss"
                        aria-label="Dismiss file card"
                      >
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <path d="M18 6L6 18M6 6l12 12" />
                        </svg>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <form onSubmit={handleAsk} className="relative">
              <div
                className="flex items-end gap-2 rounded-3xl px-4 py-3 shadow-sm"
                style={{
                  background: "var(--surface)",
                }}
              >
                {/* Upload button */}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex-shrink-0 p-2 rounded-lg transition-colors cursor-pointer"
                  style={{ color: "var(--ink-80)" }}
                  title="Upload PDF"
                  aria-label="Upload PDF"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </button>

                {/* Manage PDFs button */}
                <button
                  type="button"
                  onClick={() => setShowSourcePanel(true)}
                  className="relative flex-shrink-0 p-2 rounded-lg transition-colors cursor-pointer"
                  style={{ color: "var(--ink-80)" }}
                  title={`Manage PDFs (${sources.length})`}
                  aria-label="Manage PDFs"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <path d="M14 2v6h6M16 13H8M16 17H8M10 9H8" />
                  </svg>
                  {sources.length > 0 && (
                    <span
                      className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-medium flex items-center justify-center"
                      style={{
                        background: "var(--accent)",
                        color: "var(--paper)",
                        fontFamily: "var(--mono)",
                      }}
                    >
                      {sources.length}
                    </span>
                  )}
                </button>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,application/pdf"
                  multiple
                  className="hidden"
                  onChange={(e) => handleFileUpload(e.target.files)}
                />

                <textarea
                  ref={textareaRef}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleAsk();
                    }
                  }}
                  placeholder="Message SmartDoc..."
                  rows={1}
                  className="flex-1 resize-none bg-transparent border-0 outline-none focus:outline-none focus-visible:outline-none focus:ring-0 text-sm"
                  style={{
                    color: "var(--ink)",
                    maxHeight: "200px",
                    minHeight: "24px",
                  }}
                  disabled={asking}
                />
                <button
                  type="submit"
                  disabled={asking || !question.trim()}
                  className="flex-shrink-0 w-8 h-8 rounded-lg flex items-center justify-center transition-all disabled:opacity-40 cursor-pointer"
                  style={{
                    background: question.trim() ? "var(--accent-text)" : "var(--line)",
                    color: "var(--paper)",
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" />
                  </svg>
                </button>
              </div>
            </form>
          </div>
        </div>
        </>
        )}
      </div>

      {/* Source Panel */}
      {showSourcePanel && (
        <>
          <div
            className="fixed inset-0 bg-black bg-opacity-50 z-40"
            onClick={() => setShowSourcePanel(false)}
          />
          <div
            className="fixed right-0 top-0 bottom-0 w-[90%] max-w-sm z-50 flex flex-col animate-slideIn"
            style={{
              background: "var(--surface)",
              borderLeft: "1px solid var(--line)",
              animation: "slideInRight 0.3s ease-out",
            }}
          >
            <div className="flex items-center justify-between p-4 border-b" style={{ borderColor: "var(--line)" }}>
              <h2 className="text-sm font-medium uppercase tracking-wider" style={{ color: "var(--ink)", fontFamily: "var(--mono)" }}>
                Sources · {sources.length}
              </h2>
              <button
                type="button"
                onClick={() => setShowSourcePanel(false)}
                className="p-1 text-2xl leading-none cursor-pointer"
                style={{ color: "var(--ink-80)" }}
              >
                ×
              </button>
            </div>

            <div className="p-4 border-b" style={{ borderColor: "var(--line)" }}>
              <button
                type="button"
                disabled={uploadingCount >= 3}
                onClick={() => fileInputRef.current?.click()}
                className="w-full border border-dashed rounded-lg p-4 flex flex-col items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
                style={{
                  borderColor: "var(--line)",
                  background: "var(--paper)",
                }}
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12" />
                </svg>
                <span className="text-sm font-medium" style={{ color: "var(--ink)" }}>
                  {uploadingCount > 0 ? `Uploading ${uploadingCount} file(s)...` : "Upload PDF (max 3)"}
                </span>
                {uploadQueue.length > 0 && (
                  <span className="text-xs" style={{ color: "var(--ink-80)" }}>
                    {uploadQueue.length} in queue
                  </span>
                )}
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

            <div className="flex-1 overflow-y-auto">
              {sources.length === 0 ? (
                <div className="p-4 text-center">
                  <p className="text-sm" style={{ color: "var(--ink-80)" }}>
                    No PDFs uploaded yet.
                  </p>
                </div>
              ) : (
                <div className="divide-y" style={{ borderColor: "var(--line)" }}>
                  {sources.map((src) => {
                    const prog = progressMap[src.id];
                    const isProcessing = src.status === "pending" || src.status === "processing";
                    return (
                      <div key={src.id} className="p-4">
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-medium truncate" style={{ color: "var(--ink)" }}>
                              {src.title}
                            </div>
                            <div className="text-xs mt-0.5" style={{ color: "var(--ink-80)" }}>
                              {src.page_count} pages
                            </div>
                          </div>
                          {!isProcessing && (
                            <button
                              type="button"
                              onClick={() => handleDeleteSource(src.id)}
                              disabled={deletingId === src.id}
                              className="text-xs p-1 disabled:opacity-50 cursor-pointer"
                              style={{ color: "var(--ink-80)" }}
                            >
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                              </svg>
                            </button>
                          )}
                        </div>

                        {isProcessing && prog ? (
                          <div className="space-y-1">
                            <div className="text-xs" style={{ color: "var(--ink-80)" }}>
                              {prog.stage} · {prog.progress_percent}%
                            </div>
                            <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: "var(--line)" }}>
                              <div
                                className="h-full transition-all duration-300"
                                style={{
                                  background: "var(--accent)",
                                  width: `${prog.progress_percent}%`,
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          <div>
                            {src.status === "indexed" ? (
                              <span
                                className="inline-flex items-center px-2 py-0.5 rounded-full text-xs uppercase tracking-wide"
                                style={{
                                  background: "var(--olive)",
                                  color: "var(--paper)",
                                  fontFamily: "var(--mono)",
                                }}
                              >
                                Indexed ({src.chunk_count})
                              </span>
                            ) : (
                              <span className="text-xs" style={{ color: "var(--danger)" }}>
                                {src.status}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Detailed Evidence Viewer Modal */}
      {evidenceViewer && (
        <>
          <div
            className="fixed inset-0 bg-black bg-opacity-50 z-50"
            onClick={() => setEvidenceViewer(null)}
          />
          <div
            className="fixed inset-2 sm:inset-4 md:inset-y-8 md:inset-x-auto md:left-1/2 md:-translate-x-1/2 md:w-full md:max-w-3xl z-50 rounded-2xl border flex flex-col overflow-hidden shadow-xl"
            style={{
              background: "var(--paper)",
              borderColor: "var(--line)",
            }}
          >
            <div
              className="flex items-center justify-between gap-4 px-5 py-4 border-b"
              style={{ background: "var(--surface)", borderColor: "var(--line)" }}
            >
              <div className="flex items-center gap-3 min-w-0">
                <span
                  className="inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-semibold flex-shrink-0"
                  style={{
                    background: "var(--accent)",
                    color: "var(--paper)",
                    fontFamily: "var(--mono)",
                  }}
                >
                  {evidenceViewer.citationIndex}
                </span>
                <div className="min-w-0">
                  <div className="text-sm font-semibold truncate" style={{ color: "var(--ink)" }}>
                    {evidenceViewer.chunk.source_title}
                  </div>
                  <div
                    className="text-xs"
                    style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}
                    title="Vector cosine similarity score from retrieval"
                  >
                    Page {evidenceViewer.chunk.page_number ?? "?"} · {evidenceViewer.chunk.kind.toUpperCase()} · Vector similarity: {evidenceViewer.chunk.score.toFixed(3)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEvidenceViewer(null)}
                className="p-1 text-2xl leading-none cursor-pointer"
                style={{ color: "var(--ink-80)" }}
                aria-label="Close evidence viewer"
              >
                ×
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* Primary Cited Evidence */}
              <div
                className="rounded-xl border p-4 space-y-3"
                style={{
                  background: "var(--surface)",
                  borderColor: "var(--line)",
                  borderLeft: "4px solid var(--accent)",
                }}
              >
                <div
                  className="text-xs uppercase tracking-wider font-medium"
                  style={{ color: "var(--accent-text)", fontFamily: "var(--mono)" }}
                >
                  Cited Evidence · Page {evidenceViewer.chunk.page_number ?? "?"}
                </div>

                {evidenceViewer.chunk.kind === "image" && evidenceViewer.chunk.image_url ? (
                  <div className="space-y-3">
                    <AuthenticatedImage
                      src={evidenceViewer.chunk.image_url}
                      alt={`Extracted figure from ${evidenceViewer.chunk.source_title} page ${evidenceViewer.chunk.page_number ?? "?"}`}
                      className="w-full max-h-[420px] object-contain rounded-lg border bg-white"
                      style={{ borderColor: "var(--line)" }}
                    />
                    <p className="text-sm leading-relaxed whitespace-pre-line" style={{ color: "var(--ink)" }}>
                      {cleanSourceText(evidenceViewer.chunk.full_content || evidenceViewer.chunk.content_preview)}
                    </p>
                  </div>
                ) : (
                  <div className="prose prose-sm max-w-none text-sm leading-relaxed" style={{ color: "var(--ink)" }}>
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        table: ({ ...props }) => (
                          <div className="overflow-x-auto my-2">
                            <table className="min-w-full border-collapse text-xs" style={{ borderColor: "var(--line)" }} {...props} />
                          </div>
                        ),
                        th: ({ ...props }) => (
                          <th className="px-3 py-2 text-left font-semibold border" style={{ borderColor: "var(--line)", background: "var(--paper)" }} {...props} />
                        ),
                        td: ({ ...props }) => (
                          <td className="px-3 py-2 border" style={{ borderColor: "var(--line)" }} {...props} />
                        ),
                      }}
                    >
                      {evidenceViewer.chunk.full_content || evidenceViewer.chunk.content_preview}
                    </ReactMarkdown>
                  </div>
                )}
              </div>

              {/* Complete Page Context (Mixed Content: Text, Tables, Images) */}
              {evidenceViewer.chunk.page_number && (
                <div className="space-y-3">
                  <div
                    className="text-xs uppercase tracking-wider font-medium"
                    style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}
                  >
                    Full Page {evidenceViewer.chunk.page_number} Context
                  </div>

                  {loadingPageEvidence ? (
                    <div className="text-xs py-4" style={{ color: "var(--ink-80)" }}>
                      Loading complete page content...
                    </div>
                  ) : pageEvidence.length === 0 ? (
                    <div className="text-xs" style={{ color: "var(--ink-80)" }}>
                      Showing cited chunk above.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {pageEvidence.map((item) => {
                        const isMatch = item.parent_id === evidenceViewer.chunk.parent_id;
                        return (
                          <div
                            key={item.parent_id}
                            className="rounded-xl border p-3.5 space-y-2"
                            style={{
                              background: isMatch ? "var(--surface)" : "transparent",
                              borderColor: isMatch ? "var(--accent)" : "var(--line)",
                            }}
                          >
                            <div
                              className="flex items-center justify-between text-[11px]"
                              style={{ color: "var(--ink-80)", fontFamily: "var(--mono)" }}
                            >
                              <span>{item.kind.toUpperCase()}</span>
                              {isMatch && (
                                <span style={{ color: "var(--accent-text)" }}>MATCHED CHUNK</span>
                              )}
                            </div>

                            {item.kind === "image" && item.image_url ? (
                              <div className="space-y-2">
                                <AuthenticatedImage
                                  src={item.image_url}
                                  alt={`Page ${item.page_number ?? "?"} figure`}
                                  className="w-full max-h-[320px] object-contain rounded-lg border bg-white"
                                  style={{ borderColor: "var(--line)" }}
                                />
                                {item.raw_content && (
                                  <p className="text-xs leading-relaxed whitespace-pre-line" style={{ color: "var(--ink-80)" }}>
                                    {cleanSourceText(item.raw_content)}
                                  </p>
                                )}
                              </div>
                            ) : (
                              <div className="prose prose-sm max-w-none text-xs leading-relaxed" style={{ color: "var(--ink)" }}>
                                <ReactMarkdown
                                  remarkPlugins={[remarkGfm]}
                                  components={{
                                    table: ({ ...props }) => (
                                      <div className="overflow-x-auto my-2">
                                        <table className="min-w-full border-collapse text-xs" style={{ borderColor: "var(--line)" }} {...props} />
                                      </div>
                                    ),
                                    th: ({ ...props }) => (
                                      <th className="px-3 py-1.5 text-left font-semibold border" style={{ borderColor: "var(--line)", background: "var(--surface)" }} {...props} />
                                    ),
                                    td: ({ ...props }) => (
                                      <td className="px-3 py-1.5 border" style={{ borderColor: "var(--line)" }} {...props} />
                                    ),
                                  }}
                                >
                                  {item.raw_content}
                                </ReactMarkdown>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Image Gallery Lightbox Modal */}
      {lightboxImage && (
        <>
          <div
            className="fixed inset-0 bg-black bg-opacity-60 z-50"
            onClick={() => setLightboxImage(null)}
          />
          <div
            className="fixed inset-2 sm:inset-6 md:inset-y-10 md:inset-x-auto md:left-1/2 md:-translate-x-1/2 md:w-full md:max-w-3xl z-50 rounded-2xl border flex flex-col overflow-hidden shadow-xl"
            style={{ background: "var(--paper)", borderColor: "var(--line)" }}
          >
            <div
              className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b"
              style={{ background: "var(--surface)", borderColor: "var(--line)" }}
            >
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate" style={{ color: "var(--ink)" }}>
                  {lightboxImage.item.source_title}
                </div>
                <div className="text-xs" style={{ color: "var(--accent-text)", fontFamily: "var(--mono)" }}>
                  Page {lightboxImage.item.page_number ?? "?"} – Extracted Image {lightboxImage.indexInDoc}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="p-1 text-2xl leading-none cursor-pointer"
                style={{ color: "var(--ink-80)" }}
                aria-label="Close image preview"
              >
                ×
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
              <div className="rounded-xl border bg-white p-3 flex items-center justify-center" style={{ borderColor: "var(--line)" }}>
                <AuthenticatedImage
                  src={lightboxImage.item.image_url}
                  alt={`${lightboxImage.item.source_title} Page ${lightboxImage.item.page_number ?? "?"}`}
                  className="max-w-full max-h-[60dvh] object-contain"
                />
              </div>
              {lightboxImage.item.caption && (
                <div
                  className="rounded-xl border p-4 text-sm leading-relaxed whitespace-pre-line"
                  style={{ background: "var(--surface)", borderColor: "var(--line)", color: "var(--ink)" }}
                >
                  {cleanSourceText(lightboxImage.item.caption)}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      <style jsx>{`
        @keyframes slideInRight {
          from {
            transform: translateX(100%);
          }
          to {
            transform: translateX(0);
          }
        }
      `}</style>
    </div>
  );
}
