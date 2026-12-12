import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
} from "node:http";
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from "node:https";
import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { generate } from "selfsigned";
import { createCadStudioServer } from "./server.js";
import type { CadStore } from "./store.js";

export interface NetworkServerOptions {
  store: CadStore;
  host: string;
  port: number;
  https: boolean;
  tlsCert?: string;
  tlsKey?: string;
  widgetHtml?: string;
  authToken?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  maxBodyBytes?: number;
}
export interface RunningNetworkServer {
  server: HttpServer | HttpsServer;
  url: string;
  selfSigned: boolean;
  close(): Promise<void>;
}
async function tlsOptions(options: NetworkServerOptions) {
  if (!options.https) return null;
  if (
    (options.tlsCert && !options.tlsKey) ||
    (!options.tlsCert && options.tlsKey)
  ) {
    throw new Error("--tls-cert and --tls-key must be provided together");
  }
  if (options.tlsCert && options.tlsKey) {
    return {
      key: await readFile(options.tlsKey, "utf8"),
      cert: await readFile(options.tlsCert, "utf8"),
      selfSigned: false,
    };
  }
  const certificate = await generate(
    [{ name: "commonName", value: "localhost" }],
    {
      algorithm: "sha256",
      keyType: "ec",
      curve: "P-256",
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
        { name: "extKeyUsage", serverAuth: true },
        {
          name: "subjectAltName",
          altNames: [
            { type: 2, value: "localhost" },
            { type: 7, ip: "127.0.0.1" },
            { type: 7, ip: "::1" },
          ],
        },
      ],
    },
  );
  return { key: certificate.private, cert: certificate.cert, selfSigned: true };
}

function normalizeOrigin(value: string): string {
  const u = new URL(value);
  if (
    !["http:", "https:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash
  )
    throw new Error("Invalid allowed origin");
  return u.origin;
}
function normalizeHost(value: string, scheme: string): string {
  if (!/^(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9.-]+)(:[0-9]{1,5})?$/.test(value))
    throw new Error("Invalid allowed host");
  return new URL(`${scheme}://${value}`).host;
}
function authenticated(value: string | undefined, token: string): boolean {
  const actual = Buffer.from(value ?? ""),
    expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
class BodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
function readBody(request: IncomingMessage, maximum: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const fail = (error: Error) => {
      cleanup();
      request.pause();
      reject(error);
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maximum)
        return fail(new BodyError(413, "Request body too large"));
      chunks.push(chunk);
    };
    const aborted = () => fail(new BodyError(400, "Request aborted"));
    const end = () => {
      cleanup();
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new BodyError(400, "Invalid JSON"));
      }
    };
    const timer = setTimeout(
      () => fail(new BodyError(408, "Request body deadline exceeded")),
      15000,
    );
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      request.off("data", data);
      request.off("end", end);
      request.off("aborted", aborted);
      request.off("error", fail);
    };
    request.on("data", data);
    request.once("end", end);
    request.once("aborted", aborted);
    request.once("error", fail);
  });
}

export async function startNetworkServer(
  options: NetworkServerOptions,
): Promise<RunningNetworkServer> {
  const token = options.authToken ?? "";
  if (!/^[\x21-\x7e]{32,256}$/.test(token))
    throw new Error(
      "HTTP requires CAD_MCP_TOKEN with 32–256 printable non-space characters",
    );
  const maximum = options.maxBodyBytes ?? 30 * 1024 * 1024;
  if (!Number.isInteger(maximum) || maximum < 256 || maximum > 30 * 1024 * 1024)
    throw new Error("maxBodyBytes must be between 256 and 31457280");
  const scheme = options.https ? "https" : "http";
  const extraHosts = (options.allowedHosts ?? []).map((v) =>
    normalizeHost(v, scheme),
  );
  const extraOrigins = (options.allowedOrigins ?? []).map(normalizeOrigin);
  await options.store.ready();
  const tls = await tlsOptions(options);
  // One authenticated operator owns this store. Factories do not create separate model databases.
  const mcp = createMcpHandler(
    () =>
      createCadStudioServer({
        store: options.store,
        widgetHtml: options.widgetHtml,
      }),
    { legacy: "stateless" },
  );
  const handle = toNodeHandler(mcp);
  let port = options.port;
  const requestHandler: import("node:http").RequestListener = async (
    request,
    response,
  ) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const reject = (status: number, message: string) => {
      if (response.headersSent) return;
      response.writeHead(status, {
        "Content-Type": "application/json",
        Connection: "close",
      });
      response.end(JSON.stringify({ error: message }), () => request.destroy());
    };
    try {
      const loopbacks = ["127.0.0.1", "localhost", "[::1]"];
      const hosts = new Set([
        ...extraHosts,
        ...loopbacks.map((h) => normalizeHost(`${h}:${port}`, scheme)),
      ]);
      let host: string;
      try {
        host = normalizeHost(request.headers.host ?? "", scheme);
      } catch {
        return reject(421, "Invalid Host");
      }
      if (!hosts.has(host)) return reject(421, "Invalid Host");
      const origin = request.headers.origin;
      const origins = new Set([
        ...extraOrigins,
        ...loopbacks.map((h) => normalizeOrigin(`${scheme}://${h}:${port}`)),
      ]);
      if (origin && !origins.has(origin)) return reject(403, "Invalid Origin");
      if (origin) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Vary", "Origin");
      }
      const url = new URL(request.url ?? "/", `${scheme}://localhost`);
      if (request.method === "GET" && url.pathname === "/health") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            status: "ok",
            name: "mcp-cad-studio",
            transport: scheme,
          }),
        );
        return;
      }
      if (url.pathname !== "/mcp") return reject(404, "Not found");
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id",
          "Access-Control-Max-Age": "600",
        });
        response.end();
        return;
      }
      if (!authenticated(request.headers.authorization, token)) {
        response.setHeader("WWW-Authenticate", 'Bearer realm="cad-studio"');
        return reject(401, "Bearer authentication required");
      }
      response.setHeader(
        "Access-Control-Expose-Headers",
        "MCP-Protocol-Version, WWW-Authenticate",
      );
      if (request.method !== "POST") return await handle(request, response);
      if (
        ((request.headers["content-type"] ?? "").split(";")[0] ?? "")
          .trim()
          .toLowerCase() !== "application/json"
      )
        return reject(415, "Expected application/json");
      if (Number(request.headers["content-length"] ?? 0) > maximum)
        return reject(413, "Request body too large");
      const parsed = await readBody(request, maximum);
      await handle(request, response, parsed);
    } catch (error) {
      if (error instanceof BodyError)
        return reject(error.status, error.message);
      // Model data, paths, bodies and bearer values are never logged on transport failures.
      process.stderr.write("[cad-studio] HTTP request failed\n");
      reject(500, "Internal server error");
    }
  };
  const server = tls
    ? createHttpsServer({ key: tls.key, cert: tls.cert }, requestHandler)
    : createHttpServer(requestHandler);
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : options.port;
  const displayHost =
    options.host === "0.0.0.0" || options.host === "::"
      ? "localhost"
      : options.host;
  const authority = displayHost.includes(":")
    ? `[${displayHost}]`
    : displayHost;
  let closing: Promise<void> | undefined;
  return {
    server,
    url: `${scheme}://${authority}:${port}/mcp`,
    selfSigned: tls?.selfSigned ?? false,
    close: () =>
      (closing ??= (async () => {
        await mcp.close();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => server.closeAllConnections(), 5000);
          timer.unref();
          server.close(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      })()),
  };
}
