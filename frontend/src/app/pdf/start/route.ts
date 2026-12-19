import { start } from "workflow/api";
import { expirePdf, indexPdf } from "../../../workflows/pdf";
import { pdfBackend, protectionHeaders } from "../../../lib/pdfBackend";

async function schedule(flow: typeof indexPdf, id: string, key: string) {
  try {
    await start(flow, [id], { hook: { token: `pdf-${key}-${id}` } });
  } catch (error) {
    // A repeated browser request can reuse the already-admitted workflow.
    if (!(error instanceof Error && error.name === "HookConflictError"))
      throw error;
  }
}

export async function POST(req: Request) {
  const authorization = req.headers.get("authorization");
  if (!authorization)
    return Response.json({ detail: "Sign in first." }, { status: 401 });
  if (!process.env.CRON_SECRET) {
    return Response.json(
      { detail: "PDF processing is not configured." },
      { status: 503 },
    );
  }
  const params = new URL(req.url).searchParams;
  const query = new URLSearchParams({
    workspace_id: params.get("workspace_id") || "",
    filename: params.get("filename") || "",
  });
  const data = await req.arrayBuffer();
  if (data.byteLength > 4_500_000) {
    return Response.json(
      { detail: "Choose a PDF up to 4.5 MB." },
      { status: 413 },
    );
  }
  const upstream = await fetch(pdfBackend() + "/upload?" + query, {
    method: "POST",
    headers: {
      authorization,
      "Content-Type": "application/pdf",
      ...protectionHeaders(),
    },
    body: data,
    redirect: "error",
  });
  if (!upstream.ok)
    return new Response(upstream.body, { status: upstream.status });
  const { source, duplicate } = await upstream.json();
  if (source.status === "processing") {
    await Promise.all([
      schedule(expirePdf, source.id, "expiry"),
      schedule(indexPdf, source.id, "index"),
    ]);
  }
  return Response.json(
    { source, duplicate },
    { headers: { "Cache-Control": "no-store" } },
  );
}
