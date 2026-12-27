export function json(status: number, body: Record<string, unknown>) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}
export const unavailable = () => json(503, {
  code: "UNAVAILABLE", message: "Account service unavailable. Please try again later.",
});
// Bound actual bytes even on chunked requests. Never log bodies or database errors.
export async function readBody(request: Request, limit = 8192): Promise<Record<string, unknown> | undefined> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}
