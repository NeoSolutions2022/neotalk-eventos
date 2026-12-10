const INTERNAL_API_URL = (process.env.INTERNAL_API_URL || "http://api:8000/api/v1").replace(/\/$/, "");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

type RouteContext = { params: Promise<{ path: string[] }> };
const VIDEO_WAV_LIMIT = 44 + 10 * 16_000 * 2;
const VIDEO_TEXT_LIMIT = 16 * 1024;

async function limitedBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function proxy(request: Request, context: RouteContext): Promise<Response> {
  const { path } = await context.params;
  const incoming = new URL(request.url);
  const target = new URL(`${INTERNAL_API_URL}/${path.map(encodeURIComponent).join("/")}`);
  target.search = incoming.search;

  const headers = new Headers();
  for (const name of ["accept", "content-type", "cookie", "origin", "user-agent", "x-csrf-token"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (path[0] === "analytics" && ["config", "events"].includes(path[1])) {
    for (const name of ["access-control-request-method", "access-control-request-headers"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
  }
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", incoming.protocol.slice(0, -1));

  const isVideoExport = path[0] === "video-export" && request.method === "POST";
  const body = ["GET", "HEAD"].includes(request.method)
    ? undefined
    : isVideoExport
      ? await limitedBody(request, path[1] === "transcribe" ? VIDEO_WAV_LIMIT : VIDEO_TEXT_LIMIT)
      : await request.arrayBuffer();
  if (body === null) return Response.json({ detail: "O trecho excede o tamanho permitido." }, { status: 413 });
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body,
    ...(isVideoExport ? { signal: request.signal } : {}),
    redirect: "manual",
  });

  const responseHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) responseHeaders.append(key, value);
  });
  const bodyless = request.method === "HEAD" || [204, 205, 304].includes(upstream.status);
  return new Response(bodyless ? null : await upstream.arrayBuffer(), {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export const dynamic = "force-dynamic";
export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
export const OPTIONS = proxy;
