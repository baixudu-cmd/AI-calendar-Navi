// 本地出口绑定 fetch 测试：验证 Feishu 这类外部请求可以指定 Mac mini 的出口源地址。

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalAddressFetch } from "../src/net/local-address-fetch.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const servers: Array<{ close: () => void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

describe("local address fetch", () => {
  it.each([204, 205, 304])("returns a null body for HTTP %s", async (status) => {
    const child = mockCurl();
    const request = createLocalAddressFetch("127.0.0.1")("https://example.test/");
    await Promise.resolve();
    child.stdout.emit("data", Buffer.from(`\n__NAVI_CURL_STATUS__:${status}`));

    expect(() => child.emit("close", 0)).not.toThrow();
    const response = await request;
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
  });

  it("rejects invalid response status instead of throwing out of the curl callback", async () => {
    const child = mockCurl();
    const request = createLocalAddressFetch("127.0.0.1")("https://example.test/");
    const rejected = expect(request).rejects.toThrow();
    await Promise.resolve();
    child.stdout.emit("data", Buffer.from("\n__NAVI_CURL_STATUS__:0"));

    expect(() => child.emit("close", 0)).not.toThrow();
    await rejected;
  });

  it("posts through the requested local address and returns a fetch-like response", async () => {
    const seen: Array<{ remoteAddress?: string; body: string }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        seen.push({ remoteAddress: request.socket.remoteAddress, body: Buffer.concat(chunks).toString("utf8") });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
      });
    });
    servers.push(server);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server address missing");

    const fetchImpl = createLocalAddressFetch("127.0.0.1");
    const response = await fetchImpl(`http://127.0.0.1:${address.port}/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(seen).toEqual([{ remoteAddress: "127.0.0.1", body: "{\"hello\":\"world\"}" }]);
  });

  it("falls back to the normal fetch when no local address is configured", () => {
    expect(createLocalAddressFetch()).toBe(globalThis.fetch);
    expect(createLocalAddressFetch("")).toBe(globalThis.fetch);
  });

});

// 模拟 curl 子进程，异常响应测试不发出网络请求。
function mockCurl() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn() },
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}
