// Everything on postline.nsisong.com is a static file except /mcp and the sign-in
// pages and metadata that go with it. Those are handed to the machine running
// `postline mcp-http`, which checks keys and tokens.

interface Env {
  /** HTTPS origin of that machine, e.g. a Cloudflare Tunnel hostname. Empty turns /mcp off. */
  MCP_ORIGIN?: string;
}

const unavailable = (status: number): Response =>
  Response.json({ error: "The Postline MCP server is not available." }, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.MCP_ORIGIN) return unavailable(503);
    try {
      const { pathname, search } = new URL(request.url);
      return await fetch(new Request(new URL(pathname + search, env.MCP_ORIGIN), request), { redirect: "manual" });
    } catch {
      return unavailable(502);
    }
  },
};
