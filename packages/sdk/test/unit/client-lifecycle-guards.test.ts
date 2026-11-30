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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StitchToolClient } from "../../src/client.js";
import { StitchError } from "../../src/spec/errors.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function connectedClient(
  config?: ConstructorParameters<typeof StitchToolClient>[0],
): StitchToolClient {
  const client = new StitchToolClient({ apiKey: "k", ...config });
  client["isConnected"] = true;
  return client;
}

describe("connect/close lifecycle", () => {
  it("does not open a replacement transport when close() wins during stale shutdown", async () => {
    const connectSpy = vi
      .spyOn(Client.prototype, "connect")
      .mockResolvedValue(undefined);
    const client = new StitchToolClient({ apiKey: "k" });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    client["transport"] = {
      close: () => staleGate,
    } as StreamableHTTPClientTransport;

    const connecting = client.connect();
    await Promise.resolve();
    const closing = client.close();
    releaseStale();
    await connecting;
    await closing;

    expect(connectSpy).not.toHaveBeenCalled();
    expect(client["transport"]).toBeNull();
    expect(client["isConnected"]).toBe(false);
    expect(client.closed).toBe(true);
  });

  it("does not start a second reconnect when another call fails mid-reconnect", async () => {
    const client = connectedClient({
      retry: { attempts: 2, baseMs: 1, maxMs: 1 },
    });
    client["transport"] = {
      close: () => Promise.resolve(),
    } as StreamableHTTPClientTransport;
    vi.spyOn(Math, "random").mockReturnValue(0);

    let connectStarts = 0;
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    vi.spyOn(Client.prototype, "connect").mockImplementation(() => {
      connectStarts += 1;
      return connectGate.then(() => undefined);
    });

    let rpc = 0;
    let failSecond!: (err: Error) => void;
    const secondRpc = new Promise<never>((_resolve, reject) => {
      failSecond = reject;
    });
    vi.spyOn(Client.prototype, "callTool").mockImplementation(() => {
      rpc += 1;
      if (rpc === 1) return Promise.reject(new TypeError("fetch failed"));
      if (rpc === 2) return secondRpc;
      return Promise.resolve({
        isError: false,
        structuredContent: { ok: true },
      });
    });

    const first = client.callTool("list_projects", {});
    const second = client.callTool("list_screens", {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(connectStarts).toBe(1);

    failSecond(new TypeError("fetch failed"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(connectStarts).toBe(1);

    releaseConnect();
    await Promise.all([first, second]);
    expect(connectStarts).toBe(1);
  });

  it("an old socket failure does not drop a reconnect that already succeeded", async () => {
    const client = connectedClient({
      retry: { attempts: 2, baseMs: 1, maxMs: 1 },
    });
    client["transport"] = {
      close: () => Promise.resolve(),
    } as StreamableHTTPClientTransport;
    vi.spyOn(Math, "random").mockReturnValue(0);

    let connectStarts = 0;
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    vi.spyOn(Client.prototype, "connect").mockImplementation(() => {
      connectStarts += 1;
      return connectGate.then(() => undefined);
    });

    let rpc = 0;
    let failSecond!: (err: Error) => void;
    const secondRpc = new Promise<never>((_resolve, reject) => {
      failSecond = reject;
    });
    vi.spyOn(Client.prototype, "callTool").mockImplementation(() => {
      rpc += 1;
      if (rpc === 1) return Promise.reject(new TypeError("fetch failed"));
      if (rpc === 2) return secondRpc;
      return Promise.resolve({
        isError: false,
        structuredContent: { ok: true },
      });
    });

    const first = client.callTool("list_projects", {});
    const second = client.callTool("get_project", {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(connectStarts).toBe(1);
    releaseConnect();
    await first;

    failSecond(new TypeError("fetch failed"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await second;

    expect(connectStarts).toBe(1);
    expect(client["isConnected"]).toBe(true);
  });
});

describe("retry termination", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps Retry-After at retry.maxMs", async () => {
    vi.useFakeTimers();
    const { StreamableHTTPError } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = connectedClient({
      retry: { attempts: 2, baseMs: 10, maxMs: 50 },
    });
    const error = new StreamableHTTPError(429, "Too Many Requests");
    Object.assign(error, { retryAfter: 120 });
    const mock = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({
        isError: false,
        structuredContent: { ok: true },
      });
    client["client"].callTool = mock;

    let done = false;
    const promise = client.callTool("list_projects", {}).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(done).toBe(true);
    await promise;
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("close() during backoff rejects without waiting out Retry-After", async () => {
    vi.useFakeTimers();
    const { StreamableHTTPError } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = connectedClient({
      retry: { attempts: 3, baseMs: 10, maxMs: 1000 },
    });
    const error = new StreamableHTTPError(503, "Service Unavailable");
    Object.assign(error, { retryAfter: 120 });
    client["client"].callTool = vi.fn().mockRejectedValue(error);

    const promise = client.callTool("list_screens", {});
    const assertion = expect(promise).rejects.toMatchObject({
      code: "CLIENT_CLOSED",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await client.close();
    expect(vi.getTimerCount()).toBe(0);
    await assertion;
  });
});

describe("httpPost abort and timeout", () => {
  it("close() aborts an in-flight httpPost with CLIENT_CLOSED", async () => {
    const client = new StitchToolClient({ apiKey: "k", timeout: 300_000 });
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }),
    );

    const pending = client.httpPost("projects/p", {});
    const outcome = Promise.race([
      pending.then(
        () => "ok",
        (err: unknown) => err,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 100)),
    ]);
    await Promise.resolve();
    await client.close();
    const result = await outcome;
    expect(result).toBeInstanceOf(StitchError);
    expect((result as StitchError).code).toBe("CLIENT_CLOSED");
  });

  it("times out an httpPost at config.timeout as NETWORK_ERROR", async () => {
    const client = new StitchToolClient({ apiKey: "k", timeout: 20 });
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          signal.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted", "AbortError"));
          });
        });
      }),
    );

    const outcome = await Promise.race([
      client.httpPost("projects/p", {}).then(
        () => "ok",
        (err: unknown) => err,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 200)),
    ]);
    expect(outcome).toBeInstanceOf(StitchError);
    expect((outcome as StitchError).code).toBe("NETWORK_ERROR");
    expect((outcome as StitchError).recoverable).toBe(true);
  });
});

describe("parseToolResult fail-closed", () => {
  it("throws StitchError when an isError envelope has no content array", async () => {
    const client = connectedClient({ retry: false });
    client["client"].callTool = vi.fn().mockResolvedValue({ isError: true });
    const err = await client.callTool("list_projects", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StitchError);
    expect((err as StitchError).code).toBe("UNKNOWN_ERROR");
    expect((err as StitchError).toolName).toBe("list_projects");
  });
});
