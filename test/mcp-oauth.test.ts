import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { auth, Client, StreamableHTTPClientTransport, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { AccessStore } from "../src/mcp/access.js";
import { startMcpHttp } from "../src/mcp/http.js";
import { tmp } from "./helpers.js";

const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const APP = "https://app.example/client.json";
const BACK = "https://app.example/callback";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

async function setup(t: TestContext) {
  const base = tmp();
  const root = join(base, "acme");
  mkdirSync(root);
  writeFileSync(join(root, "postline.config.yaml"), `brand: { name: Acme }\nchannels:\n  linkedin: { type: linkedin, organization: "1" }\n`);
  const access = new AccessStore(join(base, "access.json"));
  const mine = access.create("alex", [{ id: "acme", path: root }]);
  const state = { now: new Date("2027-01-04T12:00:00Z"), fetched: 0 };
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const docs: Record<string, unknown> = { [APP]: { client_id: APP, client_name: "Test <App>", redirect_uris: [BACK, "com.example.app:/done", "http://127.0.0.1/callback", "http://localhost/callback"] } };
  const log: string[] = [];
  const start = () =>
    startMcpHttp({
      accessFile: access.file,
      mediaDir: join(base, "media"),
      host: "127.0.0.1",
      port,
      version: "0",
      publicUrl: `${origin}/mcp`,
      clock: () => state.now,
      log: (line) => log.push(line),
      fetchClient: async (url) => {
        state.fetched++;
        if (!(url in docs)) throw new Error("not found");
        return Buffer.from(JSON.stringify(docs[url]));
      },
    });
  let server = await start();
  t.after(() => server.close());

  const params = (over: Record<string, string> = {}) =>
    new URLSearchParams({ client_id: APP, redirect_uri: BACK, response_type: "code", code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s&1", resource: `${origin}/mcp`, ...over });
  const open = (over?: Record<string, string>) => fetch(`${origin}/mcp/authorize?${params(over)}`, { redirect: "manual" });
  const submit = (over: Record<string, string> = {}) => fetch(`${origin}/mcp/authorize`, { method: "POST", body: params({ key: mine.key, action: "connect", ...over }), redirect: "manual" });
  const token = async (body: Record<string, string>) => {
    const res = await fetch(`${origin}/mcp/token`, { method: "POST", body: new URLSearchParams({ client_id: APP, ...body }) });
    return { status: res.status, json: (await res.json()) as Record<string, string> };
  };
  const code = async (over?: Record<string, string>) => new URL((await submit(over)).headers.get("location")!).searchParams.get("code")!;
  const redeem = (value: string, over: Record<string, string> = {}) => token({ grant_type: "authorization_code", code: value, code_verifier: VERIFIER, redirect_uri: BACK, ...over });
  const works = async (accessToken: string) =>
    (await fetch(`${origin}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: "{}" })).status !== 401;
  const restart = async () => {
    await server.close();
    server = await start();
    await new Promise((done) => setTimeout(done, 50)); // let fetch notice its old connections closed
  };
  return { base, origin, access, mine, state, docs, log, open, submit, token, code, redeem, works, restart };
}

test("a request without a token says where to sign in, and the metadata agrees", async (t) => {
  const { origin } = await setup(t);
  const res = await fetch(`${origin}/mcp`, { method: "POST", body: "{}" });
  assert.equal(res.status, 401);
  const where = /resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate")!)![1]!;
  const resource = (await (await fetch(where)).json()) as Record<string, unknown>;
  assert.equal(resource.resource, `${origin}/mcp`);
  assert.deepEqual(resource.authorization_servers, [origin]);
  const server = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  assert.equal(server.issuer, origin);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ["none"]);
});

test("signing in with a key gives the app its own tokens, and nothing usable is stored", async (t) => {
  const { base, origin, mine, open, submit, redeem, works, restart } = await setup(t);
  const form = await open();
  assert.equal(form.status, 200);
  const html = await form.text();
  assert.match(html, /Test &#60;App&#62;/);
  assert.match(html, /<strong>app\.example<\/strong>/);
  assert.match(form.headers.get("content-security-policy")!, /frame-ancestors 'none'/);

  const back = new URL((await submit()).headers.get("location")!);
  assert.equal(back.origin + back.pathname, BACK);
  assert.equal(back.searchParams.get("state"), "s&1");
  assert.equal(back.searchParams.get("iss"), origin);
  const { status, json } = await redeem(back.searchParams.get("code")!);
  assert.equal(status, 200);
  assert.ok(await works(json.access_token!));
  await restart();
  assert.ok(await works(json.access_token!));

  const file = join(base, "mcp-oauth.json");
  const stored = readFileSync(file, "utf8");
  for (const secret of [json.access_token!, json.refresh_token!, mine.key]) assert.ok(!stored.includes(secret));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("a wrong key or a cancel gives no code", async (t) => {
  const { submit } = await setup(t);
  const wrong = await submit({ key: "pl_wrong" });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /role="alert"/);
  const cancelled = new URL((await submit({ action: "cancel", key: "" })).headers.get("location")!);
  assert.equal(cancelled.searchParams.get("error"), "access_denied");
  assert.equal(cancelled.searchParams.get("code"), null);
});

test("an address the app didn't register is never redirected to", async (t) => {
  const { open, docs } = await setup(t);
  for (const redirect_uri of ["https://evil.example/callback", `${BACK}/more`, "http://app.example/callback", "http://127.0.0.1:5000/other", "javascript:alert(1)", "javascript:/alert(1)", ""]) {
    const res = await open({ redirect_uri });
    assert.equal(res.status, 400, redirect_uri);
    assert.equal(res.headers.get("location"), null);
  }
  for (const redirect_uri of ["http://127.0.0.1:5000/callback", "http://localhost:3118/callback", "com.example.app:/done"]) assert.equal((await open({ redirect_uri })).status, 200, redirect_uri);
  docs["https://other.example/c.json"] = docs[APP];
  for (const client_id of ["https://other.example/c.json", "https://missing.example/c.json", "http://app.example/client.json", "nobody", "dcr_bm8"]) assert.equal((await open({ client_id })).status, 400, client_id);
});

test("PKCE, the right server and a single value per parameter are required", async (t) => {
  const { origin, open } = await setup(t);
  for (const over of [{ code_challenge_method: "plain" }, { code_challenge: "short" }, { resource: "https://elsewhere.example/mcp" }, { response_type: "token" }]) {
    const res = await open(over);
    assert.equal(res.status, 303);
    assert.ok(new URL(res.headers.get("location")!).searchParams.get("error"), JSON.stringify(over));
  }
  assert.equal((await fetch(`${origin}/mcp/authorize?client_id=a&client_id=b`)).status, 400);
  assert.equal((await fetch(`${origin}/mcp/register`, { method: "POST", body: "x".repeat(70_000) })).status, 400);
});

test("a code works once, for the app and verifier it was made for, within a minute", async (t) => {
  const { state, code, redeem, works } = await setup(t);
  assert.equal((await redeem(await code(), { code_verifier: "x".repeat(50) })).json.error, "invalid_grant");
  assert.equal((await redeem(await code(), { client_id: "https://other.example/c.json" })).json.error, "invalid_grant");
  assert.equal((await redeem(await code(), { redirect_uri: "https://app.example/else" })).json.error, "invalid_grant");
  const value = await code();
  const first = await redeem(value);
  assert.equal(first.status, 200);
  assert.equal((await redeem(value)).json.error, "invalid_grant");
  assert.equal(await works(first.json.access_token!), false, "reuse ends what the code gave out");
  const late = await code();
  state.now = new Date(state.now.getTime() + 61_000);
  assert.equal((await redeem(late)).json.error, "invalid_grant");
});

test("tokens expire and rotate; reusing an old refresh token ends the sign-in", async (t) => {
  const { state, token, code, redeem, works } = await setup(t);
  const first = (await redeem(await code())).json;
  const refresh = (value: string) => token({ grant_type: "refresh_token", refresh_token: value });
  state.now = new Date(state.now.getTime() + 3_601_000);
  assert.equal(await works(first.access_token!), false);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: "https://other.example/c.json" })).json.error, "invalid_grant");
  const second = (await refresh(first.refresh_token!)).json;
  const twin = (await refresh(first.refresh_token!)).json; // two refreshes at once
  assert.ok((await works(second.access_token!)) && (await works(twin.access_token!)));
  let latest = (await refresh(second.refresh_token!)).json;
  for (let i = 0; i < 12; i++) {
    state.now = new Date(state.now.getTime() + 61_000);
    latest = (await refresh(latest.refresh_token!)).json;
  }
  assert.ok(await works(latest.access_token!));
  state.now = new Date(state.now.getTime() + 61_000);
  assert.equal((await refresh(first.refresh_token!)).json.error, "invalid_grant");
  for (const held of [latest, twin]) {
    assert.equal(await works(held.access_token!), false);
    assert.equal((await refresh(held.refresh_token!)).json.error, "invalid_grant");
  }
});

test("revoking the key ends every sign-in made with it", async (t) => {
  const { access, mine, token, code, redeem, works } = await setup(t);
  const { json } = await redeem(await code());
  const unused = await code();
  access.revoke(mine.record.id);
  assert.equal(await works(json.access_token!), false);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: json.refresh_token! })).json.error, "invalid_grant");
  assert.equal((await redeem(unused)).json.error, "invalid_grant");
});

test("without a public URL there is no OAuth", async (t) => {
  const base = tmp();
  const server = await startMcpHttp({ accessFile: join(base, "a.json"), mediaDir: join(base, "m"), host: "127.0.0.1", port: 0, version: "0", log: () => {} });
  t.after(() => server.close());
  assert.equal((await fetch(server.url.replace("/mcp", "/.well-known/oauth-authorization-server"))).status, 404);
  await assert.rejects(startMcpHttp({ accessFile: join(base, "a.json"), mediaDir: join(base, "m"), host: "127.0.0.1", port: 0, version: "0", log: () => {}, publicUrl: "http://example.com/mcp" }), /https/);
});

test("end to end: an MCP client registers, signs in and calls a tool", async (t) => {
  const { origin, mine } = await setup(t);
  let client: unknown;
  let tokens: unknown;
  let verifier = "";
  let sentTo: URL | undefined;
  const provider = {
    redirectUrl: "http://127.0.0.1:9/callback",
    clientMetadata: { client_name: "SDK", redirect_uris: ["http://127.0.0.1:9/callback"], token_endpoint_auth_method: "none" },
    clientInformation: () => client,
    saveClientInformation: (value: unknown) => void (client = value),
    tokens: () => tokens,
    saveTokens: (value: unknown) => void (tokens = value),
    redirectToAuthorization: (url: URL) => void (sentTo = url),
    saveCodeVerifier: (value: string) => void (verifier = value),
    codeVerifier: () => verifier,
  } as unknown as OAuthClientProvider;
  assert.equal(await auth(provider, { serverUrl: `${origin}/mcp` }), "REDIRECT");
  const body = new URLSearchParams(sentTo!.searchParams);
  body.set("key", mine.key);
  const back = new URL((await fetch(sentTo!.origin + sentTo!.pathname, { method: "POST", body, redirect: "manual" })).headers.get("location")!);
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: provider });
  await transport.finishAuth(back.searchParams);
  const mcp = new Client({ name: "sdk", version: "1" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: provider }));
  const res = (await mcp.callTool({ name: "list_accounts", arguments: {} })) as { content: { text: string }[] };
  assert.match(res.content[0]!.text, /acme\/linkedin/);
  await mcp.close();
});
