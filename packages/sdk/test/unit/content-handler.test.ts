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

import { describe, it, expect, vi, afterEach } from "vitest";
import { ScreenContentHandler } from "../../src/content-handler.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ScreenContentHandler (Spec & Handler Pattern)", () => {
  const handler = new ScreenContentHandler();

  it("returns success result when fetch succeeds (200 OK)", async () => {
    const fakeResponse = { ok: true, status: 200 } as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse));

    const result = await handler.fetchArtifact({
      url: "https://files.example/artifact.html",
      label: "HTML for screen s-1",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.response).toBe(fakeResponse);
    }
  });

  it("returns NOT_FOUND error result without throwing on 404", async () => {
    const fakeResponse = { ok: false, status: 404 } as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse));

    const result = await handler.fetchArtifact({
      url: "https://files.example/missing.png",
      label: "screenshot for screen s-1",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("NOT_FOUND");
      expect(result.error.recoverable).toBe(false);
    }
  });

  it("returns NETWORK_ERROR error result with expiration hint on 403", async () => {
    const fakeResponse = { ok: false, status: 403 } as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse));

    const result = await handler.fetchArtifact({
      url: "https://files.example/expired.html",
      label: "HTML for screen s-1",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("NETWORK_ERROR");
      expect(result.error.message).toContain("signed URLs expire");
      expect(result.error.recoverable).toBe(true);
    }
  });

  it("returns NETWORK_ERROR error result on fetch network rejection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("socket hang up")),
    );

    const result = await handler.fetchArtifact({
      url: "https://files.example/fail.html",
      label: "HTML for screen s-1",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("NETWORK_ERROR");
      expect(result.error.message).toContain("socket hang up");
      expect(result.error.recoverable).toBe(true);
    }
  });

  it("cancels the response body when the HTTP status is not OK", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        body: { cancel },
      }),
    );

    const result = await handler.fetchArtifact({
      url: "https://files.example/missing.png",
      label: "screenshot for screen s-1",
    });

    expect(result.success).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("refuses a non-HTTPS artifact URL without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await handler.fetchArtifact({
      url: "http://127.0.0.1/latest/meta-data",
      label: "HTML for screen s-1",
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("VALIDATION_ERROR");
      expect(result.error.recoverable).toBe(false);
    }
  });

  it("does not follow a redirect to a non-HTTPS URL", async () => {
    const calls: string[] = [];
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        calls.push(String(url));
        const redirect = init?.redirect ?? "follow";
        if (redirect === "follow") {
          calls.push("http://169.254.169.254/latest/meta-data");
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve("secret"),
          });
        }
        return Promise.resolve({
          ok: false,
          status: 302,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === "location"
                ? "http://169.254.169.254/latest/meta-data"
                : null,
          },
          body: { cancel },
        });
      }),
    );

    const result = await handler.fetchArtifact({
      url: "https://files.example/signed",
      label: "HTML for screen s-1",
    });

    expect(calls).not.toContain("http://169.254.169.254/latest/meta-data");
    expect(cancel).toHaveBeenCalled();
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("follows an HTTPS redirect and returns the final response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (
          url === "https://signed.example/start" &&
          init?.redirect === "manual"
        ) {
          return Promise.resolve({
            ok: false,
            status: 302,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === "location"
                  ? "https://cdn.example/file.html"
                  : null,
            },
            body: { cancel: vi.fn().mockResolvedValue(undefined) },
          });
        }
        if (url === "https://cdn.example/file.html") {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve("<html>ok</html>"),
          });
        }
        return Promise.resolve({ ok: false, status: 302 });
      }),
    );

    const result = await handler.fetchArtifact({
      url: "https://signed.example/start",
      label: "HTML for screen s-1",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(await result.response.text()).toBe("<html>ok</html>");
    }
  });
});
