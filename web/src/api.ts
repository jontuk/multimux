import type { Server } from "./servers";

/**
 * A failed request. `status` is the HTTP status, or 0 when the request never
 * got an answer at all (daemon down, TLS refused, DNS failure) — the case the
 * UI must not confuse with "not signed in". `detail` is the daemon's own error
 * text when it sent one; Go handlers reply `{"error": "..."}` (writeJSON) or a
 * bare text body (http.Error).
 */
export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;
  constructor(status: number, path: string, detail = "") {
    super(status === 0 ? `${path}: daemon unreachable` : `${path}: ${status}${detail ? ` ${detail}` : ""}`);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

/** The daemon answered, but the caller is not (or no longer) authenticated. */
export function isUnauthorized(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 401 || e.status === 403);
}

/** The daemon never answered. */
export function isUnreachable(e: unknown): boolean {
  return e instanceof ApiError && e.status === 0;
}

/** One short sentence fit for showing a human, whatever went wrong. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return "Can't reach the daemon.";
    if (isUnauthorized(e)) return "Not signed in — reload to sign in again.";
    return e.detail ? `The daemon returned an error (${e.status}): ${e.detail}` : `The daemon returned ${e.status}.`;
  }
  return e instanceof Error ? e.message : String(e);
}

async function failed(path: string, res: Response): Promise<ApiError> {
  let detail = "";
  try {
    detail = (await res.text()).trim();
  } catch {
    // Body unreadable; the status alone still tells the caller what happened.
  }
  if (detail.startsWith("{")) {
    try {
      const parsed = JSON.parse(detail) as { error?: unknown };
      if (typeof parsed.error === "string") detail = parsed.error;
    } catch {
      // Not JSON after all — keep the raw text.
    }
  }
  if (detail.length > 200) detail = `${detail.slice(0, 200)}…`;
  return new ApiError(res.status, path, detail);
}

export async function apiFetch(server: Server, path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (server.token) headers["Authorization"] = `Bearer ${server.token}`;
  try {
    return await fetch(server.origin + path, {
      ...init,
      headers,
      credentials: server.token ? "omit" : "same-origin",
    });
  } catch {
    // fetch only rejects when the request never completed.
    throw new ApiError(0, path);
  }
}

export async function getJSON<T>(server: Server, path: string): Promise<T> {
  const res = await apiFetch(server, path);
  if (!res.ok) throw await failed(path, res);
  return (await res.json()) as T;
}

// cols is null when the daemon could not report the pane's width, or predates
// reporting it.
export async function getPaneText(
  server: Server,
  sessionId: number,
  init: RequestInit = {},
): Promise<{ text: string; cols: number | null }> {
  const path = `/api/sessions/${sessionId}/text`;
  const res = await apiFetch(server, path, init);
  if (!res.ok) throw await failed(path, res);
  const cols = Number(res.headers.get("X-Pane-Width"));
  return { text: await res.text(), cols: Number.isInteger(cols) && cols > 0 ? cols : null };
}

export type FileKind = "image" | "text" | "binary";
export type FileStat = { path: string; resolved: string; kind: FileKind; size: number };
export type FileTarget = FileStat & { line: number | null };

// results[i] answers paths[i]; null means the daemon found no such file.
export async function statFiles(
  server: Server,
  sessionId: number,
  paths: string[],
  init: RequestInit = {},
): Promise<(FileStat | null)[]> {
  const path = `/api/sessions/${sessionId}/files/stat?${paths.map((p) => `p=${encodeURIComponent(p)}`).join("&")}`;
  const res = await apiFetch(server, path, init);
  if (!res.ok) throw await failed(path, res);
  return ((await res.json()) as { results: (FileStat | null)[] }).results;
}

// Always read and write the resolved path, even if the pane has since cd'd.
function filePath(sessionId: number, resolved: string): string {
  return `/api/sessions/${sessionId}/files/content?p=${encodeURIComponent(resolved)}`;
}

export type FileContent = { blob: Blob; etag: string | null; kind: string | null };

export async function getFileContent(
  server: Server,
  sessionId: number,
  resolved: string,
  init: RequestInit = {},
): Promise<FileContent> {
  const path = filePath(sessionId, resolved);
  const res = await apiFetch(server, path, init);
  if (!res.ok) throw await failed(path, res);
  return { blob: await res.blob(), etag: res.headers.get("ETag"), kind: res.headers.get("X-File-Kind") };
}

export async function saveFileContent(
  server: Server,
  sessionId: number,
  resolved: string,
  etag: string,
  text: string,
): Promise<string> {
  const path = filePath(sessionId, resolved);
  const res = await apiFetch(server, path, {
    method: "PUT",
    headers: { "Content-Type": "text/plain; charset=utf-8", "If-Match": etag },
    body: text,
  });
  if (!res.ok) throw await failed(path, res);
  const next = res.headers.get("ETag");
  if (!next) throw new Error("The daemon did not confirm the saved version.");
  return next;
}

export async function postJSON<T>(server: Server, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(server, path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw await failed(path, res);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

export async function putJSON<T>(server: Server, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(server, path, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw await failed(path, res);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

export async function del(server: Server, path: string): Promise<void> {
  const res = await apiFetch(server, path, { method: "DELETE" });
  if (!res.ok) throw await failed(path, res);
}

// Deletes an ended session's row; the daemon otherwise keeps it so a tile can
// still say what ended. Call it when the last such tile goes away. Never
// rejects: the tile is leaving whatever the answer, and every failure is one
// the daemon covers — 404 means the row is already gone, 409 that the session
// is in fact still running and must keep its row, and a row that could not be
// reached is deleted by the daemon's own sweep once it has aged.
export async function dismissSession(server: Server, sessionId: number): Promise<void> {
  try {
    await postJSON(server, `/api/sessions/${sessionId}/dismiss`);
  } catch {
    // See above.
  }
}

export function wsURL(server: Server, path: string, params?: Record<string, string>): string {
  const query = Object.entries({ ...(server.token ? { token: server.token } : {}), ...params }).map(
    ([k, v]) => `${k}=${encodeURIComponent(v)}`,
  );
  const base = server.origin.replace(/^http/, "ws") + path;
  return query.length ? `${base}?${query.join("&")}` : base;
}
