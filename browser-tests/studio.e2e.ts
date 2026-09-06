import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
test("bundled CAD App initializes in a sandbox and creates real geometry through its host", async ({
  page,
  request,
}) => {
  const html = await readFile("dist/widget.html", "utf8");
  const methods: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction(
    "cadHostTool",
    async (params: { name: string; arguments?: unknown }) => {
      const response = await request.post("http://127.0.0.1:33109/mcp", {
        headers: {
          Authorization:
            "Bearer browser-cad-operator-token-000000000000000000000",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": params.name,
        },
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        },
      });
      expect(response.status()).toBe(200);
      const body = await response.json();
      expect(body.error).toBeUndefined();
      return body.result;
    },
  );
  await page.exposeFunction("recordHostMethod", (method: string) =>
    methods.push(method),
  );
  await page.setContent(
    '<iframe title="CAD Studio" sandbox="allow-scripts" style="width:1300px;height:900px"></iframe>',
  );
  await page.evaluate((html) => {
    const iframe = document.querySelector("iframe")!;
    window.addEventListener("message", async (event) => {
      if (
        event.source !== iframe.contentWindow ||
        event.data?.jsonrpc !== "2.0"
      )
        return;
      const message = event.data;
      await (window as any).recordHostMethod(message.method);
      if (message.id === undefined) return;
      let result: unknown;
      if (message.method === "ui/initialize")
        result = {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "Regression host", version: "1" },
          hostCapabilities: { serverTools: {}, downloadFile: {} },
          hostContext: {
            theme: "dark",
            displayMode: "inline",
            availableDisplayModes: ["inline", "fullscreen", "pip"],
          },
        };
      else if (message.method === "tools/call")
        result = await (window as any).cadHostTool(message.params);
      else result = {};
      iframe.contentWindow!.postMessage(
        { jsonrpc: "2.0", id: message.id, result },
        "*",
      );
    });
    iframe.srcdoc = html;
  }, html);
  const app = page.frameLocator("iframe");
  await expect(app.locator("#status-text")).toHaveText("Connected to MCP host");
  await app.locator("#new-model").click();
  await expect(app.locator("#model-name")).toHaveValue("Box 1");
  await expect(app.locator("#status-text")).toHaveText(
    "Synchronized with MCP host",
  );
  const canvas = app.locator("#viewport");
  await expect(canvas).toBeVisible();
  expect(
    await canvas.evaluate((c: HTMLCanvasElement) => ({
      width: c.width,
      height: c.height,
    })),
  ).toMatchObject({ width: expect.any(Number), height: expect.any(Number) });
  expect(methods).toContain("ui/initialize");
  expect(methods).toContain("tools/call");
  expect(errors).toEqual([]);
});
