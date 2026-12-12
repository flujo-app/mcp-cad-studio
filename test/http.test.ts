import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { startNetworkServer, type RunningNetworkServer } from "../src/http.js";
import { CadStore } from "../src/store.js";

const token = "test-cad-operator-" + "a".repeat(32);
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
describe("authenticated modern and legacy HTTP", () => {
  let running: RunningNetworkServer | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });
  async function start(maxBodyBytes = 4096) {
    running = await startNetworkServer({
      store: new CadStore(null),
      host: "127.0.0.1",
      port: 0,
      https: false,
      authToken: token,
      maxBodyBytes,
      widgetHtml: '<!doctype html><canvas id="viewport"></canvas>',
    });
    return running;
  }
  async function rpc(
    method: string,
    params: Record<string, unknown> = {},
    headers: Record<string, string> = {},
    id = 1,
  ) {
    return fetch(running!.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(typeof params.name === "string"
          ? { "Mcp-Name": params.name }
          : typeof params.uri === "string"
            ? { "Mcp-Name": params.uri }
            : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: { ...params, _meta: meta },
      }),
    });
  }
  it("requires a strong configured token", async () => {
    await expect(
      startNetworkServer({
        store: new CadStore(null),
        host: "127.0.0.1",
        port: 0,
        https: false,
      }),
    ).rejects.toThrow("CAD_MCP_TOKEN");
  });
  it("guards authentication, actual Host and exact Origin without exposing data", async () => {
    const server = await start();
    const health = await fetch(server.url.replace("/mcp", "/health"));
    expect(await health.json()).toEqual({
      status: "ok",
      name: "mcp-cad-studio",
      transport: "http",
    });
    for (const supplied of ["", "Bearer wrong"])
      expect(
        (
          await fetch(server.url + "?token=" + token, {
            method: "POST",
            headers: { Authorization: supplied },
          })
        ).status,
      ).toBe(401);
    for (const Origin of ["null", "https://hostile.example"])
      expect((await rpc("tools/list", {}, { Origin })).status).toBe(403);
    const hostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        server.url,
        {
          method: "POST",
          headers: {
            Host: "attacker.invalid",
            Authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(hostStatus).toBe(421);
    const origin = new URL(server.url).origin;
    const preflight = await fetch(server.url, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "Mcp-Method",
    );
  });
  it("serves modern discovery, real CAD geometry and the bundled Apps contract across requests", async () => {
    await start();
    const discovery = await rpc("server/discover");
    expect(discovery.status).toBe(200);
    expect((await discovery.json()).result.resultType).toBe("complete");
    const catalog = (await (await rpc("tools/list")).json()).result;
    expect(catalog.resultType).toBe("complete");
    expect(catalog.tools).toHaveLength(13);
    expect(typeof catalog.ttlMs).toBe("number");
    expect(catalog.cacheScope).toBeDefined();
    const ui = catalog.tools.find(
      (t: { name: string }) => t.name === "studio_ui",
    );
    expect(ui._meta.ui.resourceUri).toBe("ui://cad-studio/studio.html");
    expect(ui._meta["ui/resourceUri"]).toBe(ui._meta.ui.resourceUri);
    expect(ui.annotations.readOnlyHint).toBe(false);
    const created = (
      await (
        await rpc("tools/call", {
          name: "create_model",
          arguments: {
            name: "HTTP box",
            shape: { kind: "box", size: [2, 3, 4], center: true },
          },
        })
      ).json()
    ).result;
    expect(created.structuredContent.mesh.volume).toBeCloseTo(24);
    const modelId = created.structuredContent.activeModel.id;
    const [a, b] = await Promise.all([
      rpc("tools/call", { name: "load_model", arguments: { modelId } }, {}, 11),
      rpc("tools/list", {}, {}, 12),
    ]);
    expect((await a.json()).id).toBe(11);
    expect((await b.json()).id).toBe(12);
    const resourceReply = await (
      await rpc("resources/read", { uri: ui._meta.ui.resourceUri })
    ).json();
    expect(resourceReply.error).toBeUndefined();
    const resource = resourceReply.result;
    expect(resource.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(resource.contents[0].text).toContain("viewport");
    expect(
      (await rpc("tools/list", {}, { "Mcp-Method": "tools/call" })).status,
    ).toBe(400);
  });
  it("retains the initialized 2025 client with authenticated stateless requests", async () => {
    await start();
    const client = new Client({ name: "legacy-cad-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(running!.url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      expect((await client.listTools()).tools).toHaveLength(13);
      expect(
        (await client.callTool({ name: "list_models", arguments: {} })).isError,
      ).not.toBe(true);
    } finally {
      await client.close();
    }
  });
  it("bounds chunked bodies and returns safe malformed-body errors", async () => {
    await start(4096);
    const chunked = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          running!.url,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          },
        );
        req.on("error", reject);
        req.write("x".repeat(8192));
        req.end();
      },
    );
    expect(chunked.status).toBe(413);
    expect(chunked.body).not.toContain("xxxx");
    const malformed = await fetch(running!.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: '{"secret":"do-not-echo',
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain("do-not-echo");
  });
});
