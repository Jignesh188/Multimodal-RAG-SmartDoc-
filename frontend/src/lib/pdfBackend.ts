// Server-only service binding. Never derive a credentialed origin from the request.
export function pdfBackend() {
  const url = process.env.BACKEND_URL || process.env.NEXT_PUBLIC_API_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://127.0.0.1:8000");
  return url.replace(/\/$/, "") + "/api/v1/sources";
}

export function protectionHeaders(): Record<string, string> {
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return bypass ? { "x-vercel-protection-bypass": bypass } : {};
}
