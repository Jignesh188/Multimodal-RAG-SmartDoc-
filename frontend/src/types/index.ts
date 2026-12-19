export interface UserProfile {
  id: string;
  email: string;
  full_name: string;
  preferred_language: string;
  created_at: string;
}

export interface AuthResponse {
  access_token: string;
  token_type: "bearer";
  user: UserProfile;
}

export interface WorkspaceItem {
  id: string;
  user_id: string;
  name: string;
  description: string;
  pinecone_namespace: string;
  source_count: number;
}

export interface SourceItem {
  id: string;
  workspace_id: string;
  title: string;
  original_filename: string;
  file_size_bytes: number;
  page_count: number;
  pages_read?: number;
  chunks_processed?: number;
  chunks_total?: number;
  searchable?: boolean;
  published_page?: number;
  retry_at?: string | null;
  detected_language: string;
  status: "uploading" | "pending" | "processing" | "indexed" | "failed";
  stage?: string | null;
  progress_percent: number;
  error_message?: string | null;
  warnings?: string[];
  delete_at?: string | null;
  chunk_count: number;
  text_chunk_count: number;
  table_chunk_count: number;
  image_chunk_count: number;
  created_at: string;
}

export interface RetrievedChunk {
  parent_id: string;
  source_id: string;
  source_title: string;
  kind: "text" | "table" | "image";
  page_number?: number | null;
  chunk_index: number;
  score: number;
  language: string;
  content_preview: string;
  full_content?: string | null;
  image_url?: string | null;
  extracted_links: string[];
}

export interface PageEvidenceItem {
  parent_id: string;
  source_id: string;
  source_title: string;
  kind: "text" | "table" | "image";
  page_number?: number | null;
  chunk_index: number;
  raw_content: string;
  image_url?: string | null;
  language: string;
  extracted_links: string[];
}

export interface GalleryImageItem {
  parent_id: string;
  source_id: string;
  source_title: string;
  page_number?: number | null;
  chunk_index: number;
  image_url: string;
  caption: string;
}

export interface GalleryDocumentGroup {
  source_id: string;
  source_title: string;
  images: GalleryImageItem[];
}

export interface CitationItem {
  index: number;
  parent_id: string;
  source_id: string;
  title: string;
  kind: "text" | "table" | "image";
  page_number?: number | null;
  score: number;
  snippet: string;
  image_url?: string | null;
}

export interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  retrieved_chunks?: RetrievedChunk[];
  citations?: CitationItem[];
  model_used?: string | null;
  latency_ms?: number | null;
  isLoading?: boolean;
  isStreaming?: boolean;
}

export interface ChatSessionItem {
  id: string;
  workspace_id: string;
  user_id: string;
  title: string;
  response_language: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessageItem {
  id: string;
  session_id: string;
  workspace_id: string;
  role: "user" | "assistant";
  content: string;
  retrieved_chunks: RetrievedChunk[];
  citations: CitationItem[];
  model_used?: string | null;
  latency_ms?: number | null;
  created_at: string;
}
