import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { Ledger } from "../src/ledger.js";
import { lint } from "../src/lint.js";
import { channelView } from "../src/preview.js";
import { publishDue, type PublishOptions } from "../src/publish.js";
import { xLength } from "../src/text.js";
import { xTokenDir } from "../src/x-auth.js";
import { config, post, tmp } from "./helpers.js";

const NOW = "2026-10-27T13:05:00Z";
const FRONT = "id: p1\nat: 2026-10-27 09:00\nchannels: [x]";

interface Call {
  url: string;
  auth: string | undefined;
  body: string;
}

type Reply = (call: Call, init?: RequestInit) => Response | Promise<Response> | undefined;

/** A pretend X: everything succeeds unless `reply` answers first. Refresh tokens work once, as on X. */
function fakeX(reply: Reply = () => undefined, validRefresh = "r0") {
  const calls: Call[] = [];
  let valid = validRefresh;
  let n = 0;
  const f = (async (url: string, init?: RequestInit) => {
    const call = { url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization, body: String(init?.body ?? "") };
    calls.push(call);
    const custom = await reply(call, init);
    if (custom) return custom;
    if (url.endsWith("/oauth2/token")) {
      if (new URLSearchParams(call.body).get("refresh_token") !== valid) return Response.json({ error: "invalid_request" }, { status: 400 });
      n++;
      valid = `r${n}`;
      return Response.json({ token_type: "bearer", expires_in: 7200, access_token: `a${n}`, refresh_token: valid });
    }
    if (url.endsWith("/media/upload")) return Response.json({ data: { id: "77" } });
    if (url.endsWith("/media/metadata")) return Response.json({ data: { id: "77" } });
    if (url.endsWith("/tweets")) return Response.json({ data: { id: "123", text: "" } }, { status: 201 });
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;
  const to = (path: string) => calls.filter((c) => c.url.endsWith(path));
  return { f, calls, to };
}

function opts(f: typeof fetch, env: NodeJS.ProcessEnv = { X_ACCESS_TOKEN: "t" }, now = NOW): PublishOptions {
  return {
    now: new Date(now),
    dryRun: false,
    catchUp: false,
    deps: { env, fetch: f, root: "/", requestTimeoutMs: 50 },
    renderer: () => {
      throw new Error("no renderer in tests");
    },
    log: () => {},
  };
}

const xConfig = (extra: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => config({ channels: { x: { type: "x", ...extra } }, ...rest });

test("posts text to X with the token named in the config", async () => {
  const cfg = xConfig({ tokenEnv: "BRAND_X_TOKEN", handle: "@examplebrand" });
  const ledger = new Ledger(cfg.stateDir);
  const x = fakeX();
  const out = await publishDue(cfg, [post(cfg, FRONT, "Hello X.")], ledger, opts(x.f, { BRAND_X_TOKEN: "brand" }));
  assert.deepEqual(out.map((o) => o.result), ["published"]);
  assert.deepEqual(x.calls, [{ url: "https://api.x.com/2/tweets", auth: "Bearer brand", body: JSON.stringify({ text: "Hello X." }) }]);
  const entry = ledger.get("p1", "x");
  assert.equal(entry?.remoteId, "123");
  assert.equal(entry?.url, "https://x.com/examplebrand/status/123");
});

test("without a handle the link still points at the post", async () => {
  const cfg = xConfig();
  const out = await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(fakeX().f));
  assert.equal(out[0]!.detail, "https://x.com/i/web/status/123");
});

function withImage(cfg: ReturnType<typeof config>, bytes: Buffer) {
  const file = join(cfg.root, "a.png");
  writeFileSync(file, bytes);
  return post(cfg, `${FRONT}\nimage: ${file}\nalt: a chart`);
}

test("uploads the image and its alt text before posting", async () => {
  const cfg = xConfig();
  const bytes = Buffer.from([137, 80, 78, 71]);
  const x = fakeX();
  const out = await publishDue(cfg, [withImage(cfg, bytes)], new Ledger(cfg.stateDir), opts(x.f));
  assert.deepEqual(out.map((o) => o.result), ["published"]);
  assert.deepEqual(x.calls.map((c) => c.url.replace("https://api.x.com/2", "")), ["/media/upload", "/media/metadata", "/tweets"]);
  const bodies = x.calls.map((c) => JSON.parse(c.body) as Record<string, unknown>);
  assert.deepEqual(bodies[0], { media: bytes.toString("base64"), media_category: "tweet_image" });
  assert.deepEqual(bodies[1], { id: "77", metadata: { alt_text: { text: "a chart" } } });
  assert.deepEqual(bodies[2], { text: "Hello world.", media: { media_ids: ["77"] } });
});

test("an image over 5 MB is refused before anything is sent", async () => {
  const cfg = xConfig();
  const x = fakeX();
  const out = await publishDue(cfg, [withImage(cfg, Buffer.alloc(5 * 1024 * 1024 + 1))], new Ledger(cfg.stateDir), opts(x.f));
  assert.equal(out[0]!.result, "failed");
  assert.match(out[0]!.detail!, /X allows 5 MB/);
  assert.equal(new Ledger(cfg.stateDir).get("p1", "x")?.permanent, true);
  assert.equal(x.calls.length, 0);
});

for (const path of ["/media/upload", "/media/metadata"]) {
  test(`a 5xx on ${path} posts nothing and stays retryable`, async () => {
    const cfg = xConfig();
    const x = fakeX((c) => (c.url.endsWith(path) ? new Response("down", { status: 503 }) : undefined));
    const out = await publishDue(cfg, [withImage(cfg, Buffer.from([1]))], new Ledger(cfg.stateDir), opts(x.f));
    assert.deepEqual(out.map((o) => o.result), ["failed"]);
    assert.equal(x.to("/tweets").length, 0);
  });
}

const unclear: [string, Reply][] = [
  ["a 5xx", () => new Response("bad gateway", { status: 502 })],
  ["a 408", () => new Response("", { status: 408 })],
  ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
  ["a timeout", (_c, init) => new Promise((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(new Error("aborted"))))],
  ["a 201 without an id", () => Response.json({ data: {} }, { status: 201 })],
  ["an unreadable 201", () => new Response("<html>", { status: 201 })],
];
for (const [what, reply] of unclear) {
  test(`${what} on X's create call is uncertain and never retried automatically`, async () => {
    const cfg = xConfig();
    const p = post(cfg, FRONT);
    const x = fakeX(reply);
    const first = await publishDue(cfg, [p], new Ledger(cfg.stateDir), opts(x.f));
    assert.deepEqual(first.map((o) => o.result), ["uncertain"]);
    const second = await publishDue(cfg, [p], new Ledger(cfg.stateDir), opts(x.f, undefined, "2026-10-27T13:20:00Z"));
    assert.deepEqual(second.map((o) => o.result), ["blocked"]);
    assert.equal(x.calls.length, 1);
  });
}

test("a 4xx on X's create call is a clear failure with X's reason", async () => {
  const cfg = xConfig();
  const x = fakeX(() => Response.json({ title: "Payment Required", detail: "no credits left" }, { status: 402 }));
  const out = await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f));
  assert.deepEqual(out.map((o) => o.result), ["failed"]);
  assert.match(out[0]!.detail!, /HTTP 402 no credits left/);
  const again = await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f, undefined, "2026-10-27T14:20:00Z"));
  assert.deepEqual(again.map((o) => o.result), ["blocked"]);
  assert.equal(new Ledger(cfg.stateDir).get("p1", "x")?.permanent, true);
  assert.equal(x.calls.length, 1);
});

test("a rate limit from X is not final and waits as long as X asks", async () => {
  const cfg = xConfig();
  const x = fakeX(() => new Response("", { status: 429, headers: { "retry-after": "3600" } }));
  await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f));
  const entry = new Ledger(cfg.stateDir).get("p1", "x");
  assert.equal(entry?.status, "failed");
  assert.equal(entry?.permanent, undefined);
  assert.ok(Date.parse(entry!.nextAttemptAt!) > Date.now() + 3_500_000);
});

const refreshEnv = (dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ X_REFRESH: "r0", X_CLIENT_ID: "cid", POSTLINE_TOKENS_DIR: dir, ...extra });

test("keeps a sign-in alive: saves each new refresh token and reuses the access token until it runs out", async () => {
  const dir = tmp();
  const env = refreshEnv(dir, { X_CLIENT_SECRET: "sec" });
  const cfg = xConfig({ refreshTokenEnv: "X_REFRESH" });
  const x = fakeX();
  const send = async (id: string) => {
    const out = await publishDue(cfg, [post(cfg, FRONT.replace("p1", id))], new Ledger(cfg.stateDir), opts(x.f, env));
    assert.equal(out[0]!.result, "published", out[0]!.detail);
  };
  await send("one");
  await send("two");
  assert.equal(x.to("/oauth2/token").length, 1);
  assert.equal(x.to("/oauth2/token")[0]!.auth, `Basic ${Buffer.from("cid:sec").toString("base64")}`);
  assert.equal(new URLSearchParams(x.to("/oauth2/token")[0]!.body).has("client_id"), false);

  const file = join(xTokenDir(env, "r0"), "token.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(saved.refreshToken, "r1");
  writeFileSync(file, JSON.stringify({ ...saved, expiresAt: new Date().toISOString() }));
  await send("three");
  assert.deepEqual(x.to("/tweets").map((c) => c.auth), ["Bearer a1", "Bearer a1", "Bearer a2"]);
  // Nothing secret lands in the project, which is a git repo.
  assert.doesNotMatch(readFileSync(new Ledger(cfg.stateDir).file, "utf8"), /"(?:a|r)\d"/);
});

test("a public X app sends its client id instead of a secret", async () => {
  const cfg = xConfig({ refreshTokenEnv: "X_REFRESH" });
  const x = fakeX();
  await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f, refreshEnv(tmp())));
  const call = x.to("/oauth2/token")[0]!;
  assert.equal(call.auth, undefined);
  assert.equal(new URLSearchParams(call.body).get("client_id"), "cid");
});

test("two projects sharing a sign-in refresh it once, even at the same moment", async () => {
  const env = refreshEnv(tmp());
  const x = fakeX();
  const outs = await Promise.all(
    [0, 1].map(() => {
      const cfg = xConfig({ refreshTokenEnv: "X_REFRESH" });
      return publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f, env));
    }),
  );
  assert.deepEqual(outs.map((o) => o[0]!.result), ["published", "published"]);
  assert.equal(x.to("/oauth2/token").length, 1);
});

test("a refused refresh token posts nothing and says how to fix it", async () => {
  const cfg = xConfig({ refreshTokenEnv: "X_REFRESH" });
  const x = fakeX(undefined, "something-else");
  const out = await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f, refreshEnv(tmp())));
  assert.equal(out[0]!.result, "failed");
  assert.match(out[0]!.detail!, /sign in to X again and set X_REFRESH/);
  assert.equal(x.to("/tweets").length, 0);
});

test("a 401 on the create call is a clear failure, and the retry gets a new token", async () => {
  const cfg = xConfig({ refreshTokenEnv: "X_REFRESH" });
  const env = refreshEnv(tmp());
  const p = post(cfg, FRONT);
  const x = fakeX((c) => (c.url.endsWith("/tweets") && c.auth === "Bearer a1" ? new Response("", { status: 401 }) : undefined));
  const first = await publishDue(cfg, [p], new Ledger(cfg.stateDir), opts(x.f, env));
  assert.deepEqual(first.map((o) => o.result), ["failed"]);
  const second = await publishDue(cfg, [p], new Ledger(cfg.stateDir), opts(x.f, env, "2026-10-27T13:20:00Z"));
  assert.deepEqual(second.map((o) => o.result), ["published"]);
});

test("a GitHub Actions runner refuses to spend a refresh token it can't keep", async () => {
  const cfg = xConfig({ refreshTokenEnv: "X_REFRESH" });
  const x = fakeX();
  const home = tmp();
  const env = { X_REFRESH: "r0", X_CLIENT_ID: "cid", GITHUB_ACTIONS: "true", XDG_CONFIG_HOME: home };
  const out = await publishDue(cfg, [post(cfg, FRONT)], new Ledger(cfg.stateDir), opts(x.f, env));
  assert.match(out[0]!.detail!, /storage that survives between runs/);
  assert.equal(x.calls.length, 0);
  assert.ok(!existsSync(join(home, "postline")) || readdirSync(join(home, "postline")).length === 0);
});

test("counts characters the way X does", () => {
  assert.equal(xLength("Hello"), 5);
  assert.equal(xLength("caf\u0065\u0301"), 4);
  assert.equal(xLength("日本"), 4);
  assert.equal(xLength("👨‍👩‍👧‍👦"), 2);
  assert.equal(xLength("🇳🇬"), 2);
  assert.equal(xLength("a – b — “c”"), 11);
  assert.equal(xLength("…"), 2);
  assert.equal(xLength(`see https://example.com/${"x".repeat(200)} now`), 4 + 23 + 4);
  assert.equal(xLength("example.com"), 23);
  assert.equal(xLength("example.com/a and example.com."), 23 + 5 + 23 + 1);
  assert.equal(xLength("Node.js"), 7);
  assert.equal(xLength("me@example.com"), 14);
  // Not a real domain, so X counts every character.
  assert.ok(xLength("src/components/App.tsx/render/with/a/long/path") >= 40);
});

test("lint fails a post over 280 on X unless the channel sets longPosts", () => {
  const over = "x".repeat(281);
  const short = xConfig({}, { rules: { hookMaxChars: 100_000 } });
  const [f] = lint(short, [post(short, FRONT, over)]);
  assert.equal(f?.rule, "too-long");
  assert.equal(f?.severity, "error");
  assert.match(f!.message, /281 chars, limit is 280 \(add variants\.x\)/);
  assert.deepEqual(lint(short, [post(short, FRONT, "x".repeat(280))]), []);

  const long = xConfig({ longPosts: true }, { rules: { hookMaxChars: 100_000 } });
  assert.deepEqual(lint(long, [post(long, FRONT, over)]), []);
  assert.equal(lint(long, [post(long, FRONT, "x".repeat(25_001))])[0]?.rule, "too-long");
});

test("maxChars can lower X's limit but not raise it past 280", () => {
  const high = xConfig({ maxChars: 1000 });
  assert.match(lint(high, [post(high, FRONT, "x".repeat(281))])[0]!.message, /limit is 280/);
  const low = xConfig({ maxChars: 200 });
  assert.match(lint(low, [post(low, FRONT, "x".repeat(201))])[0]!.message, /limit is 200/);
});

test("a post that is too long for X is blocked, never cut", async () => {
  const cfg = xConfig();
  const x = fakeX();
  const out = await publishDue(cfg, [post(cfg, FRONT, "x".repeat(281))], new Ledger(cfg.stateDir), opts(x.f));
  assert.deepEqual(out.map((o) => o.result), ["blocked"]);
  assert.equal(x.calls.length, 0);
});

test("a long post is sent whole when longPosts is on", async () => {
  const cfg = xConfig({ longPosts: true });
  const x = fakeX();
  const text = "word ".repeat(200).trim();
  await publishDue(cfg, [post(cfg, FRONT, text)], new Ledger(cfg.stateDir), opts(x.f));
  assert.equal((JSON.parse(x.calls[0]!.body) as { text: string }).text, text);
});

test("lint fails alt text that X would not take", () => {
  const cfg = xConfig();
  const file = join(cfg.root, "a.png");
  writeFileSync(file, "x");
  const found = lint(cfg, [post(cfg, `${FRONT}\nimage: ${file}\nalt: ${"a".repeat(1001)}`)]);
  assert.deepEqual(found.map((f) => [f.rule, f.severity]), [["alt-too-long", "error"]]);
});

test("the preview marks the text past X's limit", () => {
  const cfg = xConfig();
  const view = channelView(cfg, post(cfg, FRONT, `https://example.com/${"y".repeat(100)} ${"x".repeat(260)}`), "x");
  assert.equal(view.count, 23 + 1 + 260);
  assert.ok(view.over);
  assert.match(view.html, /<span class="over">xxxx<\/span>$/);
});

test("X channel settings are checked", () => {
  assert.throws(() => xConfig({ handle: "not a handle" }), ConfigError);
  assert.throws(() => xConfig({ longPosts: "yes" }), ConfigError);
  assert.throws(() => xConfig({ refreshTokenEnv: "" }), ConfigError);
});

test("doctor checks the X account without posting", async () => {
  const run = async (channel: Record<string, unknown>, res: Response, env: NodeJS.ProcessEnv = { X_ACCESS_TOKEN: "t" }) => {
    const cfg = xConfig(channel);
    const urls: string[] = [];
    const f = (async (url: string) => (urls.push(url), res)) as unknown as typeof fetch;
    const checks = await runDoctor({ cfg, posts: [post(cfg, FRONT)], now: new Date("2026-10-26T00:00:00Z"), env, version: "0", fetch: f });
    assert.ok(urls.every((u) => u.includes("/users/me")));
    return checks.find((c) => c.area === "x");
  };
  const me = (username: string, subscription_type = "None") => Response.json({ data: { id: "1", username, subscription_type } });
  assert.match((await run({ handle: "ExampleBrand" }, me("examplebrand")))!.message, /signed in to X as @examplebrand/);
  assert.equal((await run({ handle: "other" }, me("examplebrand")))!.level, "error");
  assert.match((await run({ longPosts: true }, me("a")))!.message, /no X Premium/);
  assert.equal((await run({ longPosts: true }, me("a", "Premium")))!.level, "ok");
  assert.match((await run({}, new Response("", { status: 401 })))!.message, /rejected the access token/);
  assert.match((await run({}, new Response("", { status: 402 })))!.message, /no API credits/);
  assert.match((await run({}, me("a"), {}))!.message, /X_ACCESS_TOKEN is not set/);
  assert.match((await run({ refreshTokenEnv: "X_REFRESH" }, me("a"), {}))!.message, /X_REFRESH and X_CLIENT_ID are not set/);
});
