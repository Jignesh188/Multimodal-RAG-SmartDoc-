"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Brand, studio } from "../Brand";
import { useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Image as ImageIcon,
  MessageSquare,
  RefreshCw,
  ArrowUp,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  FolderOpen,
  Layers,
  LogOut,
  Menu,
  Paperclip,
  Search,
  Settings,
  SquarePen,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { authFetch, getApiUrl, getToken, logoutSession } from "@/lib/auth";
import { PDF_LIMIT, uploadPdf } from "@/lib/pdfUpload";
import type {
  ChatMessageItem,
  ChatSessionItem,
  ChatTurn,
  GalleryDocumentGroup,
  GalleryImageItem,
  PageEvidenceItem,
  RetrievedChunk,
  SourceItem,
  UserProfile,
  WorkspaceItem,
} from "@/types";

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
  transfer?: number;
  duplicate?: boolean;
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

    if (
      !src.startsWith("/api/v1/sources/images/") &&
      !/^\/api\/v1\/sources\/src_[a-f0-9]+\/pages\/\d+\/preview$/.test(src)
    ) {
      setFailed(true);
      return;
    }
    authFetch(`${getApiUrl()}${src}`)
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
        style={{
          borderColor: "var(--line)",
          color: "var(--ink-80)",
          background: "var(--paper)",
        }}
      >
        Image preview unavailable
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div
        className="rounded-lg border animate-pulse flex items-center justify-center text-xs h-28"
        style={{
          borderColor: "var(--line)",
          color: "var(--ink-80)",
          background: "var(--paper)",
        }}
      >
        Loading image...
      </div>
    );
  }

  return <img src={objectUrl} alt={alt} className={className} style={style} />;
}

function normalizeAiMarkdown(raw: string, maxCitationCount: number): string {
  if (!raw) return "";
  let text = raw
    // Normalize full-width citation brackets like 【1】 or 【1, 3】
    .replace(/【(\d+(?:\s*,\s*\d+)*)】/g, (_, nums: string) =>
      nums
        .split(",")
        .map((n) => `[${n.trim()}]`)
        .join(" "),
    )
    // Expand comma-separated numeric citations like [1, 2] -> [1] [2]
    .replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, nums: string) =>
      nums
        .split(",")
        .map((n) => `[${n.trim()}]`)
        .join(" "),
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

function groupSessionsByDate(
  sessions: ChatSessionItem[],
): { label: string; items: ChatSessionItem[] }[] {
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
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

function pdfProgress(source: SourceItem) {
  if (source.retry_at)
    return `Retry scheduled for ${new Date(source.retry_at).toLocaleTimeString()}`;
  if (source.stage === "embedding" && source.chunks_total) {
    return `Indexing ${(source.chunks_processed ?? 0).toLocaleString()} of ${source.chunks_total.toLocaleString()} chunks · ${source.progress_percent}%`;
  }
  if (source.page_count)
    return `Read ${(source.pages_read ?? 0).toLocaleString()} of ${source.page_count.toLocaleString()} pages`;
  return "Reading PDF…";
}

function Dialog({
  label,
  close,
  children,
  wide = false,
}: {
  label: string;
  close: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={wide ? "wide" : ""}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div>
        <header className="row">
          <h3>{label}</h3>
          <button aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
const size = (s: SourceItem) => (s.file_size_bytes / 1e6).toFixed(2) + " MB";
const status = (s: SourceItem) =>
  s.status === "indexed"
    ? "Ready"
    : s.status === "failed"
      ? "Failed"
      : s.status === "processing"
        ? "Processing"
        : "Queued";
export default function WorkspacePage() {
  const evidenceRequest = useRef(0),
    sessionRequest = useRef(0);
  const [search, setSearch] = useState<string | null>(null);
  const [filter, setFilter] = useState("All"),
    [sort, setSort] = useState("Upload date");
  const [detail, setDetail] = useState(""),
    [page, setPage] = useState(1);
  const [tab, setTab] = useState("All"),
    [zoom, setZoom] = useState(1);
  const [galleryFilter, setGalleryFilter] = useState("");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch("");
      }
      if (e.key === "Escape") {
        setIsSidebarOpen(false);
        setEvidenceViewer(null);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const router = useRouter();
  const [user, setUser] = useState<UserProfile | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceItem | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authError, setAuthError] = useState(false);

  const [sources, setSources] = useState<SourceItem[]>([]);
  const [quota, setQuota] = useState({ used_bytes: 0, limit_bytes: PDF_LIMIT });
  const refreshing = useRef(false);
  const refreshAgain = useRef(false);
  const sourceVersion = useRef("");
  const quietPolls = useRef(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<QueuedUpload[]>([]);
  const [chatUploads, setChatUploads] = useState<ChatUploadCard[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [question, setQuestion] = useState("");
  const [topK, setTopK] = useState(6);
  const [responseLang, setResponseLang] = useState("auto");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [asking, setAsking] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [thinkingState, setThinkingState] = useState(0);

  // Chat history (synced with MongoDB)
  const [chatSessions, setChatSessions] = useState<ChatSessionItem[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [evidenceViewer, setEvidenceViewer] =
    useState<EvidenceViewerState | null>(null);
  const [pageEvidence, setPageEvidence] = useState<PageEvidenceItem[]>([]);
  const [loadingPageEvidence, setLoadingPageEvidence] = useState(false);

  // Sidebar view & Extracted Images Gallery
  const [activeView, setActiveView] = useState<
    "chat" | "images" | "documents" | "settings"
  >("chat");
  const [galleryGroups, setGalleryGroups] = useState<GalleryDocumentGroup[]>(
    [],
  );
  const [loadingGallery, setLoadingGallery] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{
    item: GalleryImageItem;
    indexInDoc: number;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);

  const handleLogout = useCallback(async () => {
    activeStreamIdRef.current = null;
    setAuthChecking(true);
    const confirmed = await logoutSession();
    router.replace(confirmed ? "/login" : "/login?logout=unconfirmed");
  }, [router]);

  const fetchSessions = useCallback(async () => {
    if (!workspace) return;
    try {
      const res = await authFetch(
        `${getApiUrl()}/api/v1/chat/sessions?workspace_id=${workspace.id}`,
      );
      if (res.status === 401 || res.status === 403) return;
      if (res.ok) {
        const data: ChatSessionItem[] = await res.json();
        setChatSessions(data);
      }
    } catch {
      // Backend unreachable
    }
  }, [workspace]);

  const handleNewChat = useCallback(() => {
    activeStreamIdRef.current = null;
    setActiveView("chat");
    sessionRequest.current++;
    setLoadingMessages(false);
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
    const revision = ++sessionRequest.current;
    setLoadingMessages(true);
    try {
      const res = await authFetch(
        `${getApiUrl()}/api/v1/chat/sessions/${session.id}/messages`,
      );
      if (res.status === 401 || res.status === 403) return;
      if (res.ok) {
        const msgs: ChatMessageItem[] = await res.json();
        if (revision !== sessionRequest.current) return;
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
          })),
        );
      }
    } catch {
      // Ignore responses interrupted by logout or a session change.
    } finally {
      if (revision === sessionRequest.current) setLoadingMessages(false);
    }
  }, []);

  const openEvidenceViewer = useCallback(
    async (chunk: RetrievedChunk, citationIndex: number) => {
      const revision = ++evidenceRequest.current;
      setTab("All");
      setZoom(1);
      setEvidenceViewer({ chunk, citationIndex });
      setPageEvidence([]);
      if (!chunk.source_id || !chunk.page_number) return;

      setLoadingPageEvidence(true);
      try {
        const res = await authFetch(
          `${getApiUrl()}/api/v1/sources/${chunk.source_id}/pages/${chunk.page_number}/evidence`,
        );
        if (res.ok) {
          const items: PageEvidenceItem[] = await res.json();
          if (revision === evidenceRequest.current) setPageEvidence(items);
        }
      } catch {
        // Fallback to chunk's own content if page fetch fails
      } finally {
        if (revision === evidenceRequest.current) setLoadingPageEvidence(false);
      }
    },
    [],
  );

  const fetchGallery = useCallback(async () => {
    if (!workspace) return;
    setLoadingGallery(true);
    try {
      const res = await authFetch(
        `${getApiUrl()}/api/v1/sources/images/gallery?workspace_id=${workspace.id}`,
      );
      if (res.status === 401 || res.status === 403) return;
      if (res.ok) {
        const data: GalleryDocumentGroup[] = await res.json();
        setGalleryGroups(data);
      }
    } catch {
      // Backend unreachable
    } finally {
      setLoadingGallery(false);
    }
  }, [workspace]);

  const openImagesView = useCallback(() => {
    setActiveView("images");
    setIsSidebarOpen(false);
    fetchGallery();
  }, [fetchGallery]);

  const handleDeleteSession = useCallback(
    async (targetId: string, e: React.MouseEvent) => {
      e.stopPropagation();
      if (!window.confirm("Delete this conversation permanently?")) return;
      try {
        const res = await authFetch(
          `${getApiUrl()}/api/v1/chat/sessions/${targetId}`,
          {
            method: "DELETE",
          },
        );
        if (res.status === 401 || res.status === 403) return;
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
    },
    [sessionId],
  );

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
    const endSession = () => {
      activeStreamIdRef.current = null;
      setAuthChecking(true);
      router.replace("/login");
    };
    if (!getToken()) {
      endSession();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("smartdoc-session-ended", endSession);
    const init = async () => {
      try {
        const me = await authFetch(`${getApiUrl()}/api/v1/auth/me`, { signal });
        if (!me.ok) throw new Error();
        const profile: UserProfile = await me.json();
        const ws = await authFetch(`${getApiUrl()}/api/v1/workspaces`, {
          signal,
        });
        if (!ws.ok) throw new Error();
        const list: WorkspaceItem[] = await ws.json();
        if (!list.length) throw new Error();
        if (!signal.aborted && getToken()) {
          setUser(profile);
          setWorkspace(list[0]);
          setAuthChecking(false);
        }
      } catch {
        if (!signal.aborted && getToken()) setAuthError(true);
      }
    };
    init();
    return () => {
      controller.abort();
      window.removeEventListener("smartdoc-session-ended", endSession);
    };
  }, [router]);

  const fetchSources = useCallback(async () => {
    if (!workspace) return;
    if (refreshing.current) {
      refreshAgain.current = true;
      return;
    }
    refreshing.current = true;
    try {
      do {
        refreshAgain.current = false;
        const list: SourceItem[] = [];
        const endpoint = `${getApiUrl()}/api/v1/sources/overview?workspace_id=${workspace.id}`;
        let nextVersion = "";
        for (let offset = 0; ; offset += 200) {
          const version = offset
            ? ""
            : encodeURIComponent(sourceVersion.current);
          const res = await authFetch(
            `${endpoint}&offset=${offset}&version=${version}`,
            {
              signal: AbortSignal.timeout(15000),
            },
          );
          if (res.status === 401 || res.status === 403) return;
          if (!res.ok) throw new Error();
          if (res.status === 204) {
            quietPolls.current++;
            setRefreshFailed(false);
            break;
          }
          const page = await res.json();
          if (!offset) nextVersion = page.version;
          list.push(...page.sources);
          setQuota({
            used_bytes: page.used_bytes,
            limit_bytes: page.limit_bytes,
          });
          if (!page.more) break;
        }
        if (!nextVersion) continue;
        sourceVersion.current = nextVersion;
        quietPolls.current = 0;
        const byId = new Map(list.map((source) => [source.id, source]));
        setSources(Array.from(byId.values()));
        if (!refreshAgain.current) {
          setChatUploads((cards) =>
            cards.filter((card) => !card.sourceId || byId.has(card.sourceId)),
          );
        }
        setRefreshFailed(false);
      } while (refreshAgain.current);
    } catch {
      setRefreshFailed(true);
    } finally {
      refreshing.current = false;
    }
  }, [workspace]);

  useEffect(() => {
    fetchSources();
    fetchSessions();
  }, [fetchSources, fetchSessions]);

  const hasActiveSources = sources.some(
    (s) =>
      s.status === "uploading" ||
      s.status === "pending" ||
      s.status === "processing",
  );

  // Keep the quota and completed upload cards current in a tab left open overnight.
  useEffect(() => {
    if (hasActiveSources || refreshFailed) return;
    const deadline = sources.reduce(
      (earliest, source) =>
        source.delete_at
          ? Math.min(earliest, Date.parse(source.delete_at))
          : earliest,
      Infinity,
    );
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(
      fetchSources,
      Math.min(2147483647, Math.max(30000, deadline - Date.now() + 1000)),
    );
    return () => clearTimeout(timer);
  }, [sources, hasActiveSources, refreshFailed, fetchSources]);

  useEffect(() => {
    if (!hasActiveSources && !refreshFailed) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden) await fetchSources();
      if (!stopped)
        timer = setTimeout(
          poll,
          refreshFailed || quietPolls.current >= 2 ? 10000 : 3000,
        );
    };
    timer = setTimeout(poll, refreshFailed ? 10000 : 3000);
    const onVis = () => {
      if (!document.hidden) fetchSources();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [hasActiveSources, refreshFailed, fetchSources]);

  useEffect(() => {
    if (activeView === "documents") fetchSources();
  }, [activeView, fetchSources]);

  useEffect(() => {
    if (turns.length > 0 && chatEndRef.current) {
      chatEndRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [turns]);

  const processUploadQueue = useCallback(async () => {
    if (!workspace || uploadingCount >= 1 || uploadQueue.length === 0) return;

    const item = uploadQueue[0];
    setUploadQueue((prev) => prev.slice(1));
    setUploadingCount((prev) => prev + 1);
    setChatUploads((prev) =>
      prev.map((c) =>
        c.localId === item.localId ? { ...c, uploadStatus: "uploading" } : c,
      ),
    );

    try {
      const { source, duplicate } = await uploadPdf(
        item.file,
        workspace.id,
        (transfer) => {
          setChatUploads((prev) =>
            prev.map((c) =>
              c.localId === item.localId ? { ...c, transfer } : c,
            ),
          );
        },
      );
      sourceVersion.current = "";
      setSources((prev) => [source, ...prev.filter((s) => s.id !== source.id)]);
      setChatUploads((prev) =>
        prev.map((c) =>
          c.localId === item.localId
            ? { ...c, uploadStatus: "uploaded", sourceId: source.id, duplicate }
            : c,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upload failed";
      setUploadError(msg);
      setChatUploads((prev) =>
        prev.map((c) =>
          c.localId === item.localId
            ? { ...c, uploadStatus: "error", error: msg }
            : c,
        ),
      );
    } finally {
      void fetchSources();
      setUploadingCount((prev) => prev - 1);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }, [workspace, uploadQueue, uploadingCount, fetchSources]);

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

  const handleFileUpload = useCallback(
    (files: FileList | null) => {
      if (!files || files.length === 0) return;
      setUploadError(null);
      const allFiles = Array.from(files);
      const pdfFiles = allFiles.filter(
        (f) =>
          f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"),
      );
      if (pdfFiles.length < allFiles.length) {
        const errMsg = "Only PDF files are supported.";
        setUploadError(errMsg);
        setChatUploads((prev) => [
          ...prev,
          {
            localId: `err_${Date.now()}`,
            filename:
              allFiles.find((f) => !pdfFiles.includes(f))?.name ||
              "Unsupported file",
            uploadStatus: "error",
            error: errMsg,
          },
        ]);
      }
      if (pdfFiles.length > 0) {
        enqueuePdfFiles(pdfFiles);
      }
    },
    [enqueuePdfFiles],
  );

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
          if (
            file &&
            (file.type === "application/pdf" ||
              file.name.toLowerCase().endsWith(".pdf"))
          ) {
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
    if (
      !window.confirm(
        "Delete this document and its searchable evidence permanently?",
      )
    )
      return;
    setDeletingId(sourceId);
    try {
      const res = await authFetch(`${getApiUrl()}/api/v1/sources/${sourceId}`, {
        method: "DELETE",
      });
      if (res.status === 401 || res.status === 403) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || "Failed to delete");
      }
      sourceVersion.current = "";
      setSources((prev) => prev.filter((s) => s.id !== sourceId));
      setChatUploads((prev) => prev.filter((c) => c.sourceId !== sourceId));
      setGalleryGroups((prev) => prev.filter((g) => g.source_id !== sourceId));
      void fetchSources();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeletingId(null);
    }
  };

  const handleAsk = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      const trimmed = question.trim();
      if (!trimmed || asking || !workspace) return;

      setAsking(true);
      setQuestion("");
      setThinkingState(0);

      const userTurn: ChatTurn = {
        id: `u_${Date.now()}`,
        role: "user",
        content: trimmed,
      };
      const loadingTurn: ChatTurn = {
        id: `a_${Date.now()}`,
        role: "assistant",
        content: "",
        retrieved_chunks: [],
        isLoading: true,
      };
      activeStreamIdRef.current = loadingTurn.id;
      setTurns((prev) => [...prev, userTurn, loadingTurn]);

      try {
        const res = await authFetch(`${getApiUrl()}/api/v1/chat/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspace_id: workspace.id,
            session_id: sessionId,
            question: trimmed,
            top_k: topK,
            response_language: responseLang,
          }),
        });
        if (res.status === 401 || res.status === 403) return;
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Query failed");
        if (activeStreamIdRef.current !== loadingTurn.id) return;
        setSessionId(data.session_id);
        fetchSessions();

        setTurns((prev) =>
          prev.map((t) =>
            t.id === loadingTurn.id ? data.assistant_message : t,
          ),
        );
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
              : t,
          ),
        );
      } finally {
        setAsking(false);
      }
    },
    [question, asking, workspace, sessionId, topK, responseLang, fetchSessions],
  );

  if (authChecking)
    return (
      <main className={studio + " waiting"}>
        {authError ? (
          <div className="card">
            Unable to load your workspace.{" "}
            <button onClick={() => location.reload()}>Retry</button>
          </div>
        ) : (
          "Loading workspace…"
        )}
      </main>
    );
  const selected = sources.find((s) => s.id === detail);
  const ev = evidenceViewer?.chunk;
  const matches = chatSessions.filter((s) =>
    s.title.toLowerCase().includes(search?.trim().toLowerCase() || ""),
  );
  const docs = sources
    .filter((s) => filter === "All" || status(s) === filter)
    .sort((a, b) =>
      sort === "Name"
        ? a.title.localeCompare(b.title)
        : sort === "File size"
          ? b.file_size_bytes - a.file_size_bytes
          : 0,
    );
  function navigate(view: typeof activeView) {
    setIsSidebarOpen(false);
    setEvidenceViewer(null);
    if (view === "images") {
      setGalleryFilter("");
      openImagesView();
    } else setActiveView(view);
  }
  function ask(text: string) {
    setDetail("");
    setLightboxImage(null);
    navigate("chat");
    setQuestion(text);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }
  function inspect(id: string, n = 1) {
    setPage(n);
    setDetail(id);
    setZoom(1);
    setLightboxImage(null);
    setEvidenceViewer(null);
  }
  function upload() {
    fileInputRef.current?.click();
  }
  async function copy(value: string, key: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      setTimeout(() => setCopied(""), 1800);
    } catch {
      setUploadError("Clipboard unavailable. Select the text to copy it.");
    }
  }
  const initials = user?.full_name
    .split(" ")
    .map((x) => x[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  const nav = (
    <>
      {(
        [
          ["chat", "Chats", MessageSquare],
          ["documents", "My Documents", FolderOpen],
          ["images", "Images", ImageIcon],
        ] as const
      ).map(([key, title, Icon]) => (
        <button
          key={key}
          className={activeView === key ? "chosen" : ""}
          onClick={() => navigate(key)}
        >
          <Icon />
          {title}
        </button>
      ))}
    </>
  );
  const uploadButton = (
    <button className="primary" onClick={upload}>
      <Upload />
      Upload PDF
    </button>
  );
  const usage = (
    <p className="meta">
      PDF up to 4.5 MB each · {(quota.used_bytes / 1048576).toFixed(2)} of{" "}
      {quota.limit_bytes / 1048576} MB used · Auto-delete after 7 days
    </p>
  );
  function state(s: SourceItem) {
    return (
      <div>
        <span className={"tag " + s.status}>{status(s)}</span>
        {status(s) === "Processing" && (
          <>
            <progress value={s.progress_percent || undefined} max={100} />
            <small>
              {pdfProgress(s)}
              {s.searchable
                ? " · Searchable through page " + s.published_page
                : ""}
            </small>
          </>
        )}
        {s.error_message && <small className="error">{s.error_message}</small>}
      </div>
    );
  }
  const transfers = (
    <div aria-live="polite">
      {chatUploads.map((c) => {
        const s = sources.find((x) => x.id === c.sourceId);
        if (!s && c.uploadStatus === "uploaded") return null;
        return (
          <div className="card transfer row" key={c.localId}>
            <FileText />
            <div className="grow">
              <b>{c.filename}</b>
              {c.duplicate && <small>Already uploaded</small>}
              {s ? (
                state(s)
              ) : (
                <small>
                  {c.error ||
                    (c.uploadStatus === "queued" ? "Queued" : "Uploading…")}
                </small>
              )}
            </div>
            {s && <button onClick={() => inspect(s.id)}>Details</button>}
            {["uploaded", "error"].includes(c.uploadStatus) && (
              <button
                aria-label="Dismiss"
                onClick={() =>
                  setChatUploads((prev) => prev.filter((x) => x !== c))
                }
              >
                <X />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
  const preview = (id: string, n: number) => (
    <div className="preview">
      <div style={{ width: zoom * 100 + "%" }}>
        <AuthenticatedImage
          src={"/api/v1/sources/" + id + "/pages/" + n + "/preview"}
          alt={"Page " + n}
        />
      </div>
    </div>
  );
  const zoomControls = (
    <div className="inline">
      <button
        aria-label="Zoom out"
        onClick={() => setZoom(Math.max(0.5, zoom - 0.25))}
      >
        <ZoomOut />
      </button>
      {zoom * 100}%
      <button
        aria-label="Zoom in"
        onClick={() => setZoom(Math.min(3, zoom + 0.25))}
      >
        <ZoomIn />
      </button>
    </div>
  );
  const composer = (
    <div className="composerArea">
      <form onSubmit={handleAsk} className="composer">
        <textarea
          ref={textareaRef}
          rows={2}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              void handleAsk();
            }
          }}
          aria-label="Ask a question"
          placeholder="Ask anything about your documents…"
        />
        <div className="row">
          <button type="button" onClick={upload}>
            <Paperclip />
            Attach PDF
          </button>
          <button type="button" onClick={() => navigate("documents")}>
            <Layers />
            {sources.length} {sources.length === 1 ? "source" : "sources"}
          </button>
          <button
            className="primary send"
            disabled={!question.trim() || asking || loadingMessages}
            aria-label="Send question"
          >
            <ArrowUp />
          </button>
        </div>
      </form>
      {usage}
    </div>
  );
  return (
    <div
      className={studio + " shell"}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        handleFileUpload(e.dataTransfer.files);
      }}
    >
      <input
        hidden
        ref={fileInputRef}
        type="file"
        multiple
        accept="application/pdf,.pdf"
        onChange={(e) => {
          handleFileUpload(e.target.files);
          e.target.value = "";
        }}
      />
      {isSidebarOpen && (
        <button
          className="shade"
          aria-label="Close navigation"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}
      <aside className={"rail " + (isSidebarOpen ? "open" : "")}>
        <Brand />
        <button className="outlined" onClick={handleNewChat}>
          <SquarePen />
          New chat
        </button>
        <button onClick={() => setSearch("")}>
          <Search />
          Search conversations <kbd>⌘K</kbd>
        </button>
        <nav>{nav}</nav>
        <div className="history">
          {groupSessionsByDate(chatSessions).map((g) => (
            <section key={g.label}>
              <small>{g.label}</small>
              {g.items.map((s) => (
                <div
                  key={s.id}
                  className={"row " + (sessionId === s.id ? "selected" : "")}
                >
                  <button onClick={() => loadSession(s)}>
                    <span>{s.title}</span>
                  </button>
                  <button
                    aria-label="Delete conversation"
                    onClick={(e) => handleDeleteSession(s.id, e)}
                  >
                    <Trash2 />
                  </button>
                </div>
              ))}
            </section>
          ))}
        </div>
        <button className="profile" onClick={() => navigate("settings")}>
          <i>{initials}</i>
          <span>
            {user?.full_name}
            <small>{workspace?.name}</small>
          </span>
          <Settings />
        </button>
      </aside>
      <main className="stage">
        <header className="row top">
          <button
            className="mobile"
            aria-label="Open navigation"
            onClick={() => setIsSidebarOpen(true)}
          >
            <Menu />
          </button>
          <strong>
            {activeView === "chat"
              ? chatSessions.find((s) => s.id === sessionId)?.title ||
                workspace?.name
              : activeView === "images"
                ? "Extracted Images"
                : activeView === "documents"
                  ? "My Documents"
                  : "Profile & Settings"}
          </strong>
          {activeView === "chat" ? (
            <button onClick={() => navigate("documents")}>
              <BookOpen />
              View sources
            </button>
          ) : (
            uploadButton
          )}
        </header>
        {(uploadError || refreshFailed) && (
          <div className="alert row" role="alert">
            {uploadError || "Could not refresh documents."}
            <button
              onClick={() => {
                setUploadError(null);
                void fetchSources();
              }}
            >
              {uploadError ? "Dismiss" : "Retry"}
            </button>
          </div>
        )}
        {activeView === "chat" && (
          <>
            <section className={"thread " + (!turns.length ? "empty" : "")}>
              <div className="column">
                {loadingMessages ? (
                  <p>Loading conversation…</p>
                ) : !turns.length ? (
                  <div className="welcome">
                    <Layers className="mark" />
                    <h1>What would you like to explore?</h1>
                    <p>
                      Upload a document or ask a question about your knowledge
                      base.
                    </p>
                    <div className="chips">
                      {sources.slice(0, 3).map((s) => (
                        <button
                          className="outlined"
                          key={s.id}
                          onClick={() => inspect(s.id)}
                        >
                          <FileText />
                          <span>{s.title}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  turns.map((t) => {
                    const chunks = t.retrieved_chunks || [];
                    return t.role === "user" ? (
                      <div className="bubble" key={t.id}>
                        {t.content}
                      </div>
                    ) : (
                      <article key={t.id}>
                        <strong className="inline">
                          <Layers className="mark" />
                          SmartDoc
                        </strong>
                        {t.isLoading ? (
                          <p role="status">{THINKING_STATES[thinkingState]}</p>
                        ) : (
                          <>
                            <div className="reading">
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={{
                                  a: ({ href, children }) => {
                                    const n = Number(
                                      href?.match(/^#cite-(\d+)$/)?.[1],
                                    );
                                    return chunks[n - 1] ? (
                                      <button
                                        className="cite"
                                        onClick={() =>
                                          openEvidenceViewer(chunks[n - 1], n)
                                        }
                                      >
                                        {n}
                                      </button>
                                    ) : (
                                      <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                      >
                                        {children}
                                      </a>
                                    );
                                  },
                                  img: () => null,
                                }}
                              >
                                {normalizeAiMarkdown(t.content, chunks.length)}
                              </ReactMarkdown>
                            </div>
                            <div className="chips">
                              {chunks.map((c, i) => (
                                <button
                                  className="outlined"
                                  key={c.parent_id}
                                  title={c.source_title}
                                  onClick={() => openEvidenceViewer(c, i + 1)}
                                >
                                  <b>{i + 1}</b>
                                  <span>{c.source_title}</span> p.
                                  {c.page_number}
                                </button>
                              ))}
                            </div>
                            <button onClick={() => copy(t.content, t.id)}>
                              {copied === t.id ? <Check /> : <Copy />}
                              {copied === t.id ? "Copied" : "Copy"}
                            </button>
                          </>
                        )}
                      </article>
                    );
                  })
                )}
                {transfers}
                <div ref={chatEndRef} />
                {!turns.length && (
                  <>
                    {composer}
                    <div className="chips prompts">
                      {[
                        "Summarize this document",
                        "Extract key findings",
                        "Explain a table",
                      ].map((x) => (
                        <button
                          className="outlined"
                          key={x}
                          onClick={() => ask(x)}
                        >
                          {x}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </section>
            {turns.length > 0 && composer}
          </>
        )}

        {activeView === "documents" && (
          <section className="library">
            <h1>My Documents</h1>
            <p>Manage the documents available to your AI workspace.</p>
            <div className="card drop">
              <div>
                <b>Drop PDFs here or paste from your clipboard</b>
                {usage}
              </div>
              {uploadButton}
            </div>
            {chatUploads.some((c) => !c.sourceId) && transfers}
            <div className="row filters">
              <div className="chips">
                {["All", "Ready", "Processing", "Queued", "Failed"].map((x) => (
                  <button
                    key={x}
                    className={filter === x ? "chosen" : ""}
                    onClick={() => setFilter(x)}
                  >
                    {x}
                  </button>
                ))}
              </div>
              <select
                aria-label="Sort documents"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                {["Upload date", "Name", "File size"].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </div>
            <div className="card records">
              <div className="record headings">
                <span>Document name</span>
                <span>File size</span>
                <span>Pages</span>
                <span>Uploaded</span>
                <span>Status</span>
                <span>Actions</span>
              </div>
              {!docs.length && <p className="center">No documents here yet.</p>}
              {docs.map((s) => (
                <div className="record" key={s.id}>
                  <strong>
                    <FileText />
                    {s.title}
                  </strong>
                  <span>{size(s)}</span>
                  <span>
                    {s.page_count || "—"} <span className="mobile">pages</span>
                  </span>
                  <span>{new Date(s.created_at).toLocaleDateString()}</span>
                  {state(s)}
                  <div className="inline">
                    {s.status === "failed" ? (
                      <button onClick={upload}>
                        <RefreshCw />
                        Retry
                      </button>
                    ) : (
                      <button
                        disabled={!s.searchable && s.status !== "indexed"}
                        onClick={() => ask("In " + s.title + ", ")}
                      >
                        Ask
                      </button>
                    )}
                    <button onClick={() => inspect(s.id)}>Details</button>
                    <button
                      aria-label={"Delete " + s.title}
                      disabled={!!deletingId}
                      onClick={() => handleDeleteSource(s.id)}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
        {activeView === "images" && (
          <section className="library">
            <h1>Extracted Images</h1>
            <p>Figures, charts and diagrams from your documents.</p>
            <div className="row filters">
              <select
                aria-label="Filter by document"
                value={galleryFilter}
                onChange={(e) => setGalleryFilter(e.target.value)}
              >
                <option value="">All documents</option>
                {galleryGroups.map((g) => (
                  <option value={g.source_id} key={g.source_id}>
                    {g.source_title}
                  </option>
                ))}
              </select>
              <button onClick={fetchGallery}>
                <RefreshCw />
                Refresh
              </button>
            </div>
            {loadingGallery ? (
              <p>Loading figures…</p>
            ) : !galleryGroups.length ? (
              <p className="card">No extracted images yet.</p>
            ) : (
              galleryGroups
                .filter((g) => !galleryFilter || galleryFilter === g.source_id)
                .map((g) => (
                  <section key={g.source_id}>
                    <h3>{g.source_title}</h3>
                    <div className="gallery">
                      {g.images.map((item, i) => (
                        <div className="card" key={item.parent_id}>
                          <button
                            className="photo"
                            onClick={() => {
                              setZoom(1);
                              setLightboxImage({ item, indexInDoc: i });
                            }}
                          >
                            <AuthenticatedImage
                              src={item.image_url}
                              alt={"Expand figure " + (i + 1)}
                            />
                          </button>
                          <strong>
                            Figure {i + 1} · Page {item.page_number}
                          </strong>
                          <p>{item.caption || "No description available."}</p>
                          <button
                            onClick={() =>
                              ask(
                                "Explain the figure on page " +
                                  item.page_number +
                                  " of " +
                                  g.source_title,
                              )
                            }
                          >
                            Ask about image
                          </button>
                        </div>
                      ))}
                    </div>
                  </section>
                ))
            )}
          </section>
        )}
        {activeView === "settings" && (
          <section className="library preferences">
            <h1>Profile & Settings</h1>
            <p>Account details and response preferences for this workspace.</p>
            <div className="card">
              <h3>Profile</h3>
              <strong>{user?.full_name}</strong>
              <p>{user?.email}</p>
              <small>{workspace?.name}</small>
            </div>
            <div className="card">
              <h3>AI & reading preferences</h3>
              <p>These settings apply to this visit.</p>
              <label>
                Response language
                <select
                  value={responseLang}
                  onChange={(e) => setResponseLang(e.target.value)}
                >
                  {["auto", "English", "Hindi", "Gujarati"].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Evidence results
                <select
                  value={topK}
                  onChange={(e) => setTopK(Number(e.target.value))}
                >
                  {[3, 6, 8].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="card">
              <h3>Document storage</h3>
              {usage}
              <progress value={quota.used_bytes} max={quota.limit_bytes} />
            </div>
            <button className="outlined" onClick={handleLogout}>
              <LogOut />
              Sign out
            </button>
          </section>
        )}
        <nav className="mobile tabs">{nav}</nav>
      </main>
      {ev && (
        <aside className="evidence">
          <header className="row">
            <strong>{ev.source_title}</strong>
            <button
              aria-label="Close evidence"
              onClick={() => setEvidenceViewer(null)}
            >
              <X />
            </button>
          </header>
          <small>
            Citation [{evidenceViewer?.citationIndex}] · Page {ev.page_number} ·{" "}
            {(ev.score * 100).toFixed(1)}% similarity
          </small>
          <div className="chips filters">
            {["All", "Text", "Tables", "Images", "Preview"].map((x) => (
              <button
                key={x}
                className={tab === x ? "chosen" : ""}
                onClick={() => setTab(x)}
              >
                {x}
              </button>
            ))}
          </div>
          {tab === "Preview" ? (
            <>
              {zoomControls}
              {preview(ev.source_id, ev.page_number || 1)}
              <button
                onClick={() => inspect(ev.source_id, ev.page_number || 1)}
              >
                Open full viewer
              </button>
            </>
          ) : (
            <>
              <blockquote>{ev.full_content || ev.content_preview}</blockquote>
              {ev.extracted_links
                ?.filter((x) => /^https?:\/\//i.test(x))
                .map((x) => (
                  <a
                    className="block"
                    href={x}
                    key={x}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {x}
                  </a>
                ))}
              <h3>Page context</h3>
              {loadingPageEvidence ? (
                <p>Loading page…</p>
              ) : (
                pageEvidence
                  .filter(
                    (x) =>
                      tab === "All" || tab.toLowerCase().startsWith(x.kind),
                  )
                  .map((x) => (
                    <div className="reading card" key={x.parent_id}>
                      {x.image_url && (
                        <AuthenticatedImage
                          src={x.image_url}
                          alt="Page figure"
                        />
                      )}
                      {x.kind === "table" ? (
                        <>
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            components={{ img: () => null }}
                          >
                            {x.raw_content}
                          </ReactMarkdown>
                          <button
                            onClick={() => copy(x.raw_content, x.parent_id)}
                          >
                            <Copy />
                            {copied === x.parent_id ? "Copied" : "Copy table"}
                          </button>
                          <button
                            onClick={() =>
                              ask(
                                "Explain the table on page " +
                                  x.page_number +
                                  " of " +
                                  x.source_title,
                              )
                            }
                          >
                            Ask about table
                          </button>
                        </>
                      ) : (
                        x.raw_content
                      )}
                    </div>
                  ))
              )}
              {!loadingPageEvidence &&
                !pageEvidence.some(
                  (x) => tab === "All" || tab.toLowerCase().startsWith(x.kind),
                ) && <p>No additional evidence available.</p>}
            </>
          )}
        </aside>
      )}
      {search !== null && (
        <Dialog label="Search conversations" close={() => setSearch(null)}>
          <input
            autoFocus
            placeholder="Search by conversation title"
            aria-label="Search by title"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches.length) {
                setSearch(null);
                void loadSession(matches[0]);
              }
            }}
          />
          <div className="results">
            {matches.map((s) => (
              <button
                key={s.id}
                onClick={() => {
                  setSearch(null);
                  void loadSession(s);
                }}
              >
                <MessageSquare />
                {s.title}
              </button>
            ))}
          </div>
          <small>{matches.length} matching conversations</small>
        </Dialog>
      )}
      {selected && (
        <Dialog wide label={selected.title} close={() => setDetail("")}>
          <small>
            {size(selected)} · {selected.page_count} pages ·{" "}
            {selected.detected_language.toUpperCase()} · {selected.chunk_count}{" "}
            indexed chunks
          </small>
          {state(selected)}
          {selected.warnings?.map((w) => (
            <p key={w}>{w}</p>
          ))}
          <div className="row controls">
            <button
              className="primary"
              disabled={!selected.searchable && selected.status !== "indexed"}
              onClick={() => ask("In " + selected.title + ", ")}
            >
              Ask questions
            </button>
            <button
              disabled={!!deletingId}
              onClick={() => handleDeleteSource(selected.id)}
            >
              <Trash2 />
              Delete document
            </button>
          </div>
          <p>
            {selected.text_chunk_count} text chunks ·{" "}
            {selected.table_chunk_count} table chunks ·{" "}
            {selected.image_chunk_count} indexed images
          </p>
          {selected.delete_at && (
            <small>
              Auto-deletes {new Date(selected.delete_at).toLocaleString()}
            </small>
          )}
          {!!selected.page_count && selected.status !== "failed" && (
            <>
              <div className="row controls">
                <div className="inline">
                  <button
                    disabled={page <= 1}
                    aria-label="Previous page"
                    onClick={() => setPage(page - 1)}
                  >
                    <ChevronLeft />
                  </button>
                  Page {page} of {selected.page_count}
                  <button
                    disabled={page >= selected.page_count}
                    aria-label="Next page"
                    onClick={() => setPage(page + 1)}
                  >
                    <ChevronRight />
                  </button>
                </div>
                {zoomControls}
              </div>
              {preview(selected.id, page)}
            </>
          )}
        </Dialog>
      )}
      {lightboxImage && (
        <Dialog
          wide
          label={
            "Figure " +
            (lightboxImage.indexInDoc + 1) +
            " · " +
            lightboxImage.item.source_title
          }
          close={() => setLightboxImage(null)}
        >
          {zoomControls}
          <div className="preview">
            <div style={{ width: zoom * 100 + "%" }}>
              <AuthenticatedImage
                src={lightboxImage.item.image_url}
                alt="Expanded figure"
              />
            </div>
          </div>
          <p>{lightboxImage.item.caption}</p>
          <button
            onClick={() =>
              inspect(
                lightboxImage.item.source_id,
                lightboxImage.item.page_number || 1,
              )
            }
          >
            Open source document
          </button>
          <button
            onClick={() =>
              ask(
                "Explain the figure on page " +
                  lightboxImage.item.page_number +
                  " of " +
                  lightboxImage.item.source_title,
              )
            }
          >
            Ask about image
          </button>
        </Dialog>
      )}
    </div>
  );
}
