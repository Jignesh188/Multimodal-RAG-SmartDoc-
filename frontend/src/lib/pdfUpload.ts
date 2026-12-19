import { authFetch, getToken } from "./auth";
import type { SourceItem } from "@/types";

export const PDF_LIMIT = 20 * 1024 * 1024;

interface Reservation {
  source: SourceItem;
  duplicate: boolean;
}

class UploadError extends Error {}

async function sendPdf(
  url: string,
  init: RequestInit,
  token: string,
): Promise<Reservation> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (getToken() !== token)
      throw new UploadError("Sign in again to resume your upload.");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const res = await authFetch(url, {
        ...init,
        signal: controller.signal,
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body) return body;
      if (res.status < 500 && res.status !== 408) {
        const msg =
          typeof body?.detail === "string"
            ? body.detail
            : body?.detail?.[0]?.msg;
        throw new UploadError(
          msg ||
            (res.status === 413
              ? "Choose a PDF up to 4.5 MB."
              : "PDF upload rejected."),
        );
      }
    } catch (error) {
      if (error instanceof UploadError) throw error;
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < 2)
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
  throw new UploadError("Upload interrupted. Select the same PDF to retry.");
}

export async function uploadPdf(
  file: File,
  workspaceId: string,
  progress: (percent: number) => void,
) {
  const token = getToken();
  if (!token) throw new UploadError("Sign in to upload.");
  if (!file.name.toLowerCase().endsWith(".pdf"))
    throw new UploadError("Choose a .pdf file.");
  if (!file.size) throw new UploadError("This PDF is empty.");
  if (file.size > 4_500_000)
    throw new UploadError("Choose a PDF up to 4.5 MB.");
  if (!(await file.slice(0, 1024).text()).trimStart().startsWith("%PDF-")) {
    throw new UploadError("This file does not have a PDF header.");
  }
  const query = new URLSearchParams({
    workspace_id: workspaceId,
    filename: file.name,
  });
  const result = await sendPdf(
    "/pdf/start?" + query,
    {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: file,
    },
    token,
  );
  progress(100);
  return result;
}
