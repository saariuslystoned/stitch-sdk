// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/** Upper bound for a single artifact body (HTML or screenshot bytes). */
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

/** Matches StitchToolClient's default request timeout. */
export const DEFAULT_FETCH_TIMEOUT_MS = 300_000;

const MAX_REDIRECTS = 5;

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseTooLargeError";
  }
}

type HeaderBag = { get?: (name: string) => string | null };
type CancellableBody = { cancel?: () => Promise<void> | void };
type ReadableBody = {
  getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
};

function headerGet(res: Response, name: string): string | null {
  const headers = (res as { headers?: HeaderBag }).headers;
  if (!headers || typeof headers.get !== "function") return null;
  return headers.get(name);
}

/** Release a response body so a non-OK or abandoned fetch cannot pin a socket. */
export async function cancelBody(res: Response): Promise<void> {
  const body = (res as { body?: CancellableBody | null }).body;
  if (!body || typeof body.cancel !== "function") return;
  try {
    await body.cancel();
  } catch {
    // Already consumed or already cancelled.
  }
}

function assertHttps(url: URL): void {
  if (url.protocol !== "https:") {
    throw new UnsafeUrlError(`Refusing non-HTTPS URL (${url.protocol})`);
  }
}

/**
 * Fetch a signed artifact URL.
 *
 * Only HTTPS is allowed, including every redirect hop. Non-OK bodies are
 * left for the caller to cancel. The request aborts at `timeoutMs`.
 */
export async function fetchHttps(
  rawUrl: string,
  opts?: { timeoutMs?: number },
): Promise<Response> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`Refusing invalid URL: ${rawUrl}`);
  }
  assertHttps(current);

  const signal = AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(current.href, { redirect: "manual", signal });
    // Only an explicit 3xx is a redirect. A missing status (test doubles,
    // or a body-only response) must be returned to the caller as-is.
    const status = res.status;
    if (typeof status !== "number" || status < 300 || status >= 400) {
      return res;
    }

    const location = headerGet(res, "location");
    await cancelBody(res);
    if (!location || hop === MAX_REDIRECTS) {
      throw new UnsafeUrlError(
        location
          ? "Refusing redirect: too many redirects"
          : "Refusing redirect with no Location",
      );
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new UnsafeUrlError("Refusing redirect to an invalid URL");
    }
    assertHttps(next);
    current = next;
  }

  throw new UnsafeUrlError("Refusing redirect: too many redirects");
}

function contentLength(res: Response): number | undefined {
  const raw = headerGet(res, "content-length");
  if (raw == null || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Read a response body up to `maxBytes`. A declared or streamed overrun
 * cancels the body and throws instead of buffering the rest.
 */
export async function readBounded(
  res: Response,
  maxBytes: number = MAX_ARTIFACT_BYTES,
): Promise<Uint8Array> {
  const declared = contentLength(res);
  if (declared !== undefined && declared > maxBytes) {
    await cancelBody(res);
    throw new ResponseTooLargeError(
      `Response exceeds ${maxBytes} byte limit (content-length ${declared})`,
    );
  }

  const stream = (res as { body?: ReadableBody | null }).body;
  if (stream && typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const value = step.value;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new ResponseTooLargeError(
            `Response exceeds ${maxBytes} byte limit`,
          );
        }
        chunks.push(value);
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  if (typeof res.arrayBuffer === "function") {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new ResponseTooLargeError(
        `Response exceeds ${maxBytes} byte limit`,
      );
    }
    return new Uint8Array(buf);
  }

  if (typeof res.text === "function") {
    const text = await res.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) {
      throw new ResponseTooLargeError(
        `Response exceeds ${maxBytes} byte limit`,
      );
    }
    return bytes;
  }

  throw new Error("Response has no readable body");
}
