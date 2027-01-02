import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AccessStore, type Principal } from "./access.js";
import { fetchPublic } from "./fetch-url.js";
import { MAX_MEDIA_BYTES, MediaStore } from "./media.js";
import { OAuthServer } from "./oauth.js";
import { buildServer, type ToolDeps } from "./tools.js";

// The remote MCP endpoint: Streamable HTTP, a bearer key or an
// OAuth access token on every request, no sessions. TLS is the job of the proxy or tunnel in front of it.

export const MCP_PATH = "/mcp";
const MAX_FORM_BYTES = 64 * 1024;
/** A full-size image in base64, plus the JSON around it. */
const MAX_BODY_BYTES = Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 64 * 1024;
/** Browsers send Origin. Nothing but Claude's own sites has a reason to call this from one. */
const ALLOWED_ORIGINS = new Set(["https://claude.ai", "https://claude.com"]);

export interface McpHttpOptions {
  accessFile: string;
  mediaDir: string;
  host: string;
  port: number;
  version: string;
  /** The https address people enter in their app. Without it there is no OAuth, only keys. */
  publicUrl?: string;
  oauthFile?: string;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  clock?: () => Date;
  fetchUrl?: ToolDeps["fetchUrl"];
  fetchClient?: (url: string, maxBytes: number) => Promise<Buffer>;
  lockWaitMs?: number;
}

export interface McpHttpServer {
  url: string;
  close: () => Promise<void>;
}

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify({ error: message }));
}

/** undefined when the body is over the limit. */
async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer | undefined> {
  if (Number(req.headers["content-length"] ?? 0) > limit) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function startMcpHttp(options: McpHttpOptions): Promise<McpHttpServer> {
  const access = new AccessStore(options.accessFile);
  access.keys(); // a broken access file should stop the server here, not fail every call
  const clock = options.clock ?? (() => new Date());
  const deps: ToolDeps = {
    media: new MediaStore(options.mediaDir, clock),
    env: options.env ?? process.env,
    clock,
    fetchUrl: options.fetchUrl ?? fetchPublic,
    log: options.log,
    version: options.version,
    ...(options.lockWaitMs === undefined ? {} : { lockWaitMs: options.lockWaitMs }),
  };
  const oauth =
    options.publicUrl === undefined
      ? undefined
      : new OAuthServer({
          publicUrl: options.publicUrl,
          file: options.oauthFile ?? join(dirname(options.accessFile), "mcp-oauth.json"),
          access,
          clock,
          // An app's own description of itself: no redirects, and quick enough for the person waiting.
          fetchDocument: options.fetchClient ?? ((url, max) => fetchPublic(url, max, { accept: "application/json", redirects: 0, timeoutMs: 5_000 })),
          log: options.log,
        });
  const handler = createMcpHandler(
    (ctx) => {
      const principal = ctx.authInfo?.extra?.principal as Principal | undefined;
      if (!principal) throw new Error("request reached the MCP handler without a user");
      return buildServer(principal, deps);
    },
    { maxRequestBodySize: MAX_BODY_BYTES, onerror: (error) => options.log(`mcp: ${error.message}`) },
  );

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const target = req.url ?? "/";
    const path = target.split("?", 1)[0]!;
    if (path === "/healthz" && req.method === "GET") return void res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    if (path !== MCP_PATH) {
      const answer = await oauth?.handle(req.method ?? "GET", path, target.slice(path.length + 1), req.headers["content-type"], async () => (await readBody(req, MAX_FORM_BYTES))?.toString("utf8"));
      if (!answer) return reply(res, 404, "not found");
      // A refused body may still be arriving, so don't keep the connection.
      return void res.writeHead(answer.status, { ...answer.headers, ...(req.complete ? {} : { Connection: "close" }) }).end(answer.body);
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return reply(res, 403, "origin not allowed");
    const principal = access.authenticate(req.headers.authorization) ?? oauth?.authenticate(req.headers.authorization);
    if (!principal) {
      return reply(res, 401, "Send a Postline API key as: Authorization: Bearer <key>", { "WWW-Authenticate": oauth?.challenge(req.headers.authorization !== undefined) ?? 'Bearer realm="postline"', Connection: "close" });
    }
    const body = await readBody(req);
    if (!body) return reply(res, 413, "request is too large", { Connection: "close" });

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      // The key goes no further than this function.
      if (name === "authorization" || value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const method = req.method ?? "GET";
    const request = new Request(`http://localhost${MCP_PATH}`, {
      method,
      headers,
      signal: abort.signal,
      ...(method === "GET" || method === "HEAD" ? {} : { body: new Uint8Array(body) }),
    });
    const response = await handler.fetch(request, { authInfo: { token: "", clientId: principal.keyId, scopes: [], extra: { principal } } });
    res.writeHead(response.status, { ...Object.fromEntries(response.headers), "Cache-Control": "no-store" });
    if (response.body) await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res);
    else res.end();
  };

  const server = createServer((req, res) => {
    serve(req, res).catch((error: unknown) => {
      if (res.destroyed) return; // the client hung up
      options.log(`mcp: ${(error as Error).stack ?? String(error)}`);
      if (res.headersSent) res.destroy();
      else reply(res, 500, "internal error");
    });
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  const host = options.host.includes(":") ? `[${options.host}]` : options.host;
  return {
    url: `http://${host}:${port}${MCP_PATH}`,
    close: async () => {
      await handler.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
