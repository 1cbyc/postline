import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { loadPosts } from "../src/content.js";
import { Ledger, type Entry } from "../src/ledger.js";
import { withStateLock } from "../src/lock.js";
import { AccessStore } from "../src/mcp/access.js";
import { checkUrl, fetchPublic, isPublicAddress } from "../src/mcp/fetch-url.js";
import { startMcpHttp } from "../src/mcp/http.js";
import { inspectImage, MediaError, MediaStore } from "../src/mcp/media.js";
import { publishDue } from "../src/publish.js";
import { tmp } from "./helpers.js";

const NOW = new Date("2027-01-04T12:00:00Z");
const SLOT = "2027-01-05T09:00:00-05:00";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

// Results are JSON that each test picks apart.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function project(root: string, channels: string, extra = ""): string {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "postline.config.yaml"), `brand: { name: Acme }\ntimezone: America/New_York\nlibrary: { enabled: false }\nchannels:\n${channels}\n${extra}`);
  return root;
}

interface Call {
  ok: boolean;
  text: string;
  json: Json;
}

async function setup(t: TestContext, options: { rules?: string; channels?: string; lockWaitMs?: number } = {}) {
  const base = tmp();
  const channels = options.channels ?? `  linkedin: { type: linkedin, organization: "1", name: Acme page }\n  bluesky: { type: bluesky }\n  hook: { type: webhook, url: "http://127.0.0.1:9/" }`;
  const root = project(join(base, "acme"), channels, options.rules);
  const otherRoot = project(join(base, "other"), `  linkedin: { type: linkedin, organization: "2" }`);
  const accessFile = join(base, "access.json");
  const access = new AccessStore(accessFile);
  const mine = access.create("alex", [{ id: "acme", path: root }]);
  const theirs = access.create("sam", [{ id: "other", path: otherRoot }]);
  const state = { now: NOW };
  const log: string[] = [];
  const server = await startMcpHttp({
    accessFile,
    mediaDir: join(base, "media"),
    host: "127.0.0.1",
    port: 0,
    version: "0.0.0-test",
    log: (line) => log.push(line),
    env: { BLUESKY_IDENTIFIER: "acme.example", LINKEDIN_ACCESS_TOKEN: "super-secret-token" },
    clock: () => state.now,
    fetchUrl: async (url) => (url.endsWith("big") ? Buffer.alloc(5_000_001) : PNG),
    lockWaitMs: options.lockWaitMs ?? 2_000,
  });
  t.after(() => server.close());
  const connect = async (key: string) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    t.after(() => client.close());
    return client;
  };
  const client = await connect(mine.key);
  const caller = (c: Client) => async (name: string, args: Record<string, unknown> = {}): Promise<Call> => {
    const res = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return { ok: !res.isError, text, json: res.isError ? undefined : JSON.parse(text) };
  };
  const call = caller(client);
  const schedule = async (args: Record<string, unknown> = {}): Promise<Json> => {
    const res = await call("schedule_post", { account_id: "acme/linkedin", text: "Hello world.", scheduled_at: SLOT, ...args });
    assert.ok(res.ok, res.text);
    return res.json.post;
  };
  const record = (postId: string, channel: string, entry: Partial<Entry> & { status: Entry["status"] }, at = NOW) => {
    const ledger = new Ledger(join(root, ".postline"));
    ledger.set(postId.split("/")[1]!, channel, entry, at);
    ledger.save();
  };
  return { root, server, access, mine, theirs, state, log, client, call, other: caller(await connect(theirs.key)), schedule, record };
}

test("every tool is offered, described, and marked as reading or writing", async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["delete_post", "get_post", "list_accounts", "list_attention", "list_published", "list_scheduled", "schedule_post", "update_post", "upload_media"]);
  for (const tool of tools) {
    assert.ok((tool.description ?? "").length > 100, tool.name);
    assert.equal(tool.annotations?.readOnlyHint, /^(list|get)_/.test(tool.name), tool.name);
  }
});

test("requests without a valid key are refused, and a revoked key stops working", async (t) => {
  const { server, access, mine } = await setup(t);
  const post = (headers: Record<string, string>) => fetch(server.url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
  const none = await post({});
  assert.equal(none.status, 401);
  assert.match(none.headers.get("www-authenticate") ?? "", /^Bearer/);
  assert.equal((await post({ Authorization: "Bearer pl_wrong" })).status, 401);
  assert.equal((await fetch(`${server.url}?key=${mine.key}`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await post({ Authorization: `Bearer ${mine.key}`, Origin: "https://evil.example" })).status, 403);
  assert.notEqual((await post({ Authorization: `Bearer ${mine.key}` })).status, 401);
  assert.ok(access.revoke(mine.record.id));
  assert.equal((await post({ Authorization: `Bearer ${mine.key}` })).status, 401);
});

test("the access file holds no usable key and is private", async (t) => {
  const { access, mine } = await setup(t);
  assert.ok(!readFileSync(access.file, "utf8").includes(mine.key));
  if (process.platform !== "win32") assert.equal(statSync(access.file).mode & 0o777, 0o600);
});

test("list_accounts names each account and leaks no secrets", async (t) => {
  const { call } = await setup(t);
  const { json, text } = await call("list_accounts");
  assert.deepEqual(
    json.accounts.map((a: Json) => [a.account_id, a.platform, a.name, a.handle, a.max_characters]),
    [
      ["acme/linkedin", "linkedin", "Acme page", "organization 1", 3000],
      ["acme/bluesky", "bluesky", "Acme", "acme.example", 300],
      ["acme/hook", "webhook", "Acme", null, 100_000],
    ],
  );
  assert.ok(!text.includes("super-secret") && !text.includes("127.0.0.1"));
});

test("a user can't see or touch another user's accounts and posts", async (t) => {
  const { schedule, other } = await setup(t);
  const post = await schedule();
  for (const [name, args] of [
    ["get_post", { post_id: post.post_id }],
    ["update_post", { post_id: post.post_id, text: "mine now" }],
    ["delete_post", { post_id: post.post_id }],
    ["list_scheduled", { account_id: "acme/linkedin" }],
    ["schedule_post", { account_id: "acme/linkedin", text: "hi", scheduled_at: SLOT }],
    ["get_post", { post_id: `other/../../acme/${post.post_id.split("/")[1]}` }],
  ] as const) {
    const res = await other(name, args);
    assert.ok(!res.ok && /There is no/.test(res.text), `${name}: ${res.text}`);
  }
  assert.equal((await other("list_scheduled")).json.total, 0);
  assert.deepEqual((await other("list_accounts")).json.accounts.map((a: Json) => a.account_id), ["other/linkedin"]);
});

test("schedule_post writes an ordinary post file in UTC", async (t) => {
  const { root, schedule } = await setup(t);
  const text = "---\nFirst line: with a colon\n\n---\n#CI";
  const post = await schedule({ text });
  assert.equal(post.scheduled_at, "2027-01-05T14:00:00Z");
  assert.equal(post.scheduled_at_local, "2027-01-05T09:00:00-05:00");
  assert.equal(post.accounts[0].status, "scheduled");
  const [saved] = loadPosts(loadConfig(root));
  assert.equal(saved!.at, "2027-01-05T14:00:00Z");
  assert.equal(saved!.body, text);
  assert.deepEqual(saved!.problems, []);
});

test("schedule_post refuses a taken slot by naming the post, and force overrides it", async (t) => {
  const { root, call, schedule } = await setup(t);
  const first = await schedule();
  const clash = await call("schedule_post", { account_id: "acme/linkedin", text: "Second", scheduled_at: "2027-01-05T14:00:30Z" });
  assert.ok(!clash.ok);
  assert.match(clash.text, /slot_taken/);
  assert.ok(clash.text.includes(first.post_id.split("/")[1]));
  await schedule({ account_id: "acme/bluesky" });
  const forced = await schedule({ text: "Second", force: true });
  assert.equal(forced.accounts[0].status, "scheduled");
  // Neither post may be blocked by the publisher's own slot check.
  const cfg = loadConfig(root);
  const sent: string[] = [];
  const outcomes = await publishDue(cfg, loadPosts(cfg), new Ledger(cfg.stateDir), {
    now: new Date(SLOT), dryRun: true, catchUp: false, deps: { env: {}, fetch, root }, renderer: () => { throw new Error("no card"); }, log: (l) => sent.push(l),
  });
  assert.deepEqual(outcomes.map((o) => o.result), ["dry-run", "dry-run", "dry-run"]);
});

test("two calls racing for one slot can't both win", async (t) => {
  const { call } = await setup(t);
  const args = { account_id: "acme/linkedin", text: "Race", scheduled_at: SLOT };
  const results = await Promise.all([1, 2, 3, 4].map(() => call("schedule_post", args)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  const keyed = await Promise.all([1, 2, 3].map(() => call("schedule_post", { ...args, scheduled_at: "2027-01-06T09:00:00Z", idempotency_key: "k" })));
  assert.equal(new Set(keyed.map((r) => r.json.post.post_id)).size, 1);
  assert.equal(keyed.filter((r) => r.json.created).length, 1);
});

test("an idempotency key returns the first post, per account, and isn't revived by a cancel", async (t) => {
  const { call, schedule } = await setup(t);
  const first = await schedule({ idempotency_key: "launch" });
  const again = await call("schedule_post", { account_id: "acme/linkedin", text: "Changed", scheduled_at: "2027-01-07T09:00:00Z", idempotency_key: "launch" });
  assert.equal(again.json.created, false);
  assert.equal(again.json.post.post_id, first.post_id);
  assert.equal(again.json.post.text, "Hello world.");
  assert.notEqual((await schedule({ account_id: "acme/bluesky", idempotency_key: "launch" })).post_id, first.post_id);
  await call("delete_post", { post_id: first.post_id });
  const after = await call("schedule_post", { account_id: "acme/linkedin", text: "Hello", scheduled_at: SLOT, idempotency_key: "launch" });
  assert.match(after.text, /has been cancelled/);
});

test("bad times and text are refused with a reason, and nothing is saved", async (t) => {
  const { root, call } = await setup(t, { rules: "rules: { bannedPhrases: [synergy], maxHashtags: 1 }" });
  const tries: [Record<string, unknown>, RegExp][] = [
    [{ scheduled_at: "2027-01-05T09:00:00" }, /time zone/],
    [{ scheduled_at: "2027-02-30T09:00:00Z" }, /invalid date/],
    [{ scheduled_at: "2027-01-04T11:59:00Z" }, /in_past/],
    [{ text: "x".repeat(3001) }, /3001 chars, limit is 3000/],
    [{ text: "Real synergy #a #b" }, /2 hashtags, max is 1.*synergy/],
    [{ account_id: "acme/nope" }, /list_accounts/],
    [{ account_id: "acme/__proto__" }, /list_accounts/],
    [{ media_ids: ["m_" + "0".repeat(32)] }, /upload it again/],
    [{ media_ids: ["a", "b"] }, /one image/],
  ];
  for (const [args, expected] of tries) {
    const res = await call("schedule_post", { account_id: "acme/linkedin", text: "Hi", scheduled_at: SLOT, ...args });
    assert.ok(!res.ok);
    assert.match(res.text, expected);
  }
  assert.equal(loadPosts(loadConfig(root)).length, 0);
});

test("list_scheduled pages past 200 posts without gaps, and filters", async (t) => {
  const { root, call } = await setup(t);
  mkdirSync(join(root, "posts"), { recursive: true });
  for (let i = 0; i < 230; i++) {
    const at = new Date(Date.parse("2027-02-01T00:00:00Z") + i * 3_600_000).toISOString();
    writeFileSync(join(root, "posts", `p${i}.md`), `---\nat: ${at}\nchannels: [${i % 2 ? "linkedin" : "bluesky"}]\n---\n\nPost number ${i}${i === 7 ? " Needle" : ""}\n`);
  }
  writeFileSync(join(root, "posts", "draft.md"), "---\nat: 2027-02-01 09:00\nstatus: draft\nchannels: [linkedin]\n---\n\nDraft\n");
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const res: Call = await call("list_scheduled", cursor ? { cursor } : {});
    assert.equal(res.json.total, 230);
    seen.push(...res.json.posts.map((p: Json) => p.post_id));
    cursor = res.json.next_cursor;
  } while (cursor);
  assert.deepEqual(seen, Array.from({ length: 230 }, (_, i) => `acme/p${i}`));
  assert.equal((await call("list_scheduled", { account_id: "acme/linkedin" })).json.total, 115);
  assert.deepEqual((await call("list_scheduled", { query: "needle" })).json.posts.map((p: Json) => p.post_id), ["acme/p7"]);
  const range = await call("list_scheduled", { from: "2027-02-01T01:00:00+01:00", to: "2027-02-01T03:00:00Z" });
  assert.deepEqual(range.json.posts.map((p: Json) => p.post_id), ["acme/p0", "acme/p1", "acme/p2"]);
  assert.match((await call("list_scheduled", { cursor: "junk" })).text, /cursor is not valid/);
});

test("get_post shows a hand-written post, its own text per account, and what blocks it", async (t) => {
  const { root, call } = await setup(t);
  mkdirSync(join(root, "posts"), { recursive: true });
  writeFileSync(join(root, "posts", "hand.md"), `---\nat: 2027-01-05 09:00\nchannels: [linkedin, bluesky]\nvariants:\n  bluesky: ${"y".repeat(301)}\n---\n\nLong one\n`);
  const { json } = await call("get_post", { post_id: "acme/hand" });
  assert.equal(json.scheduled_at, "2027-01-05T14:00:00Z");
  assert.equal(json.accounts[1].own_text.length, 301);
  assert.deepEqual(json.accounts.map((a: Json) => a.status), ["blocked", "blocked"]);
  assert.match(json.problems[0], /301 chars/);
  assert.match((await call("get_post", { post_id: "acme/missing" })).text, /not_found/);
});

test("update_post changes only what it's given and keeps the rest of the file", async (t) => {
  const { root, call } = await setup(t);
  mkdirSync(join(root, "posts"), { recursive: true });
  const file = join(root, "posts", "hand.md");
  writeFileSync(file, "---\nat: 2027-01-05 09:00 # launch day\nchannels: [linkedin]\ntopic: launch\n---\n\nOld text\n");
  const res = await call("update_post", { post_id: "acme/hand", text: "New text" });
  assert.ok(res.ok, res.text);
  assert.equal(res.json.text, "New text");
  assert.match(readFileSync(file, "utf8"), /at: 2027-01-05 09:00 # launch day\n[^]*topic: launch\n---\n\nNew text\n$/);
  const moved = await call("update_post", { post_id: "acme/hand", scheduled_at: "2027-01-06T10:00:00Z" });
  assert.equal(moved.json.scheduled_at, "2027-01-06T10:00:00Z");
  assert.equal(moved.json.text, "New text");
  assert.match((await call("update_post", { post_id: "acme/hand" })).text, /nothing_to_change/);
  assert.match((await call("update_post", { post_id: "acme/hand", text: "x".repeat(3001) })).text, /rejected/);
  assert.match(readFileSync(file, "utf8"), /New text/);
});

test("update_post won't move a post onto a taken slot", async (t) => {
  const { call, schedule } = await setup(t);
  await schedule();
  const second = await schedule({ scheduled_at: "2027-01-06T09:00:00-05:00" });
  assert.match((await call("update_post", { post_id: second.post_id, scheduled_at: SLOT })).text, /slot_taken/);
  assert.ok((await call("update_post", { post_id: second.post_id, scheduled_at: SLOT, force: true })).ok);
});

test("published and possibly published posts can't be changed or cancelled", async (t) => {
  const { call, schedule, record } = await setup(t);
  const cases: [Partial<Entry> & { status: Entry["status"] }, RegExp][] = [
    [{ status: "published", url: "https://example.com/1" }, /already_sent/],
    [{ status: "uncertain", error: "timed out" }, /needs_review/],
    [{ status: "attempting" }, /needs_review/],
    [{ status: "failed", error: "timed out", unclear: true }, /needs_review/],
    [{ status: "failed", error: "HTTP 503", retryBefore: "2027-01-04T12:30:00Z" }, /needs_review/],
  ];
  for (const [i, [entry, expected]] of cases.entries()) {
    const post = await schedule({ scheduled_at: `2027-01-1${i}T09:00:00Z` });
    record(post.post_id, "linkedin", entry);
    assert.match((await call("update_post", { post_id: post.post_id, text: "No" })).text, expected);
    assert.match((await call("delete_post", { post_id: post.post_id })).text, expected);
    assert.equal((await call("get_post", { post_id: post.post_id })).json.text, "Hello world.");
  }
});

test("a failed post is sent again once it's fixed and given a new time", async (t) => {
  const { root, state, call, schedule, record } = await setup(t);
  const post = await schedule();
  record(post.post_id, "linkedin", { status: "failed", attempts: 3, error: "HTTP 422 text rejected" });
  state.now = new Date("2027-01-05T15:00:00Z");
  assert.match((await call("update_post", { post_id: post.post_id, text: "Fixed" })).text, /needs_new_time/);
  const res = await call("update_post", { post_id: post.post_id, text: "Fixed", scheduled_at: "2027-01-05T16:00:00Z" });
  assert.equal(res.json.accounts[0].status, "scheduled");
  assert.equal(new Ledger(join(root, ".postline")).all().length, 0);
});

test("delete_post takes the post off the schedule but keeps the file", async (t) => {
  const { root, call, schedule } = await setup(t);
  const post = await schedule();
  const res = await call("delete_post", { post_id: post.post_id });
  assert.equal(res.json.cancelled, true);
  assert.equal(loadPosts(loadConfig(root)).length, 0);
  assert.equal(readdirSync(join(root, "posts", "_cancelled")).length, 1);
  assert.match((await call("get_post", { post_id: post.post_id })).text, /has been cancelled/);
  await schedule(); // the slot is free again
});

test("edits wait for a publish run, then say it's busy", async (t) => {
  const { root, call } = await setup(t, { lockWaitMs: 300 });
  await withStateLock(join(root, ".postline"), async () => {
    const res = await call("schedule_post", { account_id: "acme/linkedin", text: "Hi", scheduled_at: SLOT });
    assert.match(res.text, /publishing right now.*busy/);
  });
  assert.ok((await call("schedule_post", { account_id: "acme/linkedin", text: "Hi", scheduled_at: SLOT })).ok);
});

test("a lock left by another machine is reported as needing a person", async (t) => {
  const { root, call } = await setup(t);
  mkdirSync(join(root, ".postline"), { recursive: true });
  writeFileSync(join(root, ".postline", "publish.lock"), JSON.stringify({ pid: 1, host: "another-machine", since: NOW.toISOString() }));
  assert.match((await call("schedule_post", { account_id: "acme/linkedin", text: "Hi", scheduled_at: SLOT })).text, /publish\.lock.*\[locked\]/);
});

test("upload_media checks the real file type and size", async (t) => {
  const { call } = await setup(t);
  const up = (args: Record<string, unknown>) => call("upload_media", { filename: "a.png", mime_type: "image/png", ...args });
  const good = await up({ data_base64: PNG.toString("base64"), alt_text: "A dot" });
  assert.match(good.json.media_id, /^m_[0-9a-f]{32}$/);
  assert.deepEqual([good.json.width, good.json.height], [1, 1]);
  assert.ok((await up({ url: "https://example.com/a.png" })).ok);
  assert.match((await up({})).text, /exactly one/);
  assert.match((await up({ data_base64: "!!" })).text, /not valid base64/);
  assert.match((await up({ data_base64: Buffer.from("<svg/>").toString("base64") })).text, /not a PNG or JPEG/);
  assert.match((await up({ data_base64: PNG.toString("base64"), mime_type: "image/jpeg" })).text, /file is image\/png/);
  assert.match((await up({ url: "https://example.com/big" })).text, /limit is 5 MB/);
});

test("an uploaded image is attached, kept with the project, replaced and removed", async (t) => {
  const { root, call, other, schedule } = await setup(t, { rules: "rules: { requireAlt: true }" });
  const { json: media } = await call("upload_media", { filename: "a.png", mime_type: "image/png", data_base64: PNG.toString("base64"), alt_text: "A dot" });
  const post = await schedule({ media_ids: [media.media_id] });
  assert.deepEqual(post.media_ids, [media.media_id]);
  const [saved] = loadPosts(loadConfig(root));
  assert.equal(saved!.alt, "A dot");
  assert.ok(saved!.image!.startsWith(root) && existsSync(saved!.image!));
  assert.match((await other("schedule_post", { account_id: "other/linkedin", text: "Hi", scheduled_at: SLOT, media_ids: [media.media_id] })).text, /no uploaded image/);
  assert.ok((await call("update_post", { post_id: post.post_id, media_ids: [media.media_id] })).ok);
  assert.deepEqual((await call("update_post", { post_id: post.post_id, media_ids: [] })).json.media_ids, []);
});

test("uploads expire after 30 days", async (t) => {
  const { root, call } = await setup(t);
  const args = { filename: "a.png", mime_type: "image/png", data_base64: PNG.toString("base64") };
  const first = (await call("upload_media", args)).json.media_id;
  const old = new Date(NOW.getTime() - 31 * 86_400_000);
  utimesSync(join(root, "..", "media", "alex", `${first}.bin`), old, old);
  const use = () => call("schedule_post", { account_id: "acme/linkedin", text: "Hi", scheduled_at: SLOT, media_ids: [first] });
  assert.match((await use()).text, /expired/);
  await call("upload_media", { ...args, alt_text: "new" });
  assert.match((await use()).text, /expired/);
});

test("a retried schedule_post works after its upload is gone", async (t) => {
  const { root, call, schedule } = await setup(t);
  const { json: media } = await call("upload_media", { filename: "a.png", mime_type: "image/png", data_base64: PNG.toString("base64") });
  const args = { media_ids: [media.media_id], idempotency_key: "launch" };
  const first = await schedule(args);
  rmSync(join(root, "..", "media", "alex", `${media.media_id}.bin`));
  assert.equal((await schedule(args)).post_id, first.post_id);
});

test("uploading the same image again works when the store is full", () => {
  const store = new MediaStore(tmp(), () => NOW, PNG.length);
  const first = store.save("alex", PNG, "image/png");
  assert.equal(store.save("alex", PNG, "image/png").id, first.id);
  assert.throws(() => store.save("alex", PNG, "image/png", "other"), MediaError);
});

test("editing the text of a Bluesky post checks the image it already has", async (t) => {
  const { root, call } = await setup(t);
  mkdirSync(join(root, "posts"), { recursive: true });
  writeFileSync(join(root, "posts", "big.png"), Buffer.alloc(2_000_001));
  writeFileSync(join(root, "posts", "hand.md"), "---\nat: 2027-01-05T09:00:00Z\nstatus: ready\nchannels: [bluesky]\nimage: big.png\n---\nHello\n");
  assert.match((await call("update_post", { post_id: "acme/hand", text: "New" })).text, /Bluesky allows/);
  assert.match(readFileSync(join(root, "posts", "hand.md"), "utf8"), /Hello/);
});

test("two commands can't change the keys at once", async (t) => {
  const { access, mine } = await setup(t);
  writeFileSync(`${access.file}.tmp`, "");
  assert.throws(() => access.revoke(mine.record.id), /another command/);
  rmSync(`${access.file}.tmp`);
  assert.ok(access.revoke(mine.record.id));
});

test("list_published reports URLs and failure reasons, newest first, and pages", async (t) => {
  const { call, schedule, record } = await setup(t);
  const a = await schedule({ text: "First" });
  const b = await schedule({ text: "Second", scheduled_at: "2027-01-06T09:00:00Z" });
  record(a.post_id, "linkedin", { status: "published", remoteId: "urn:1", url: "https://linkedin.example/1" }, new Date("2027-01-05T14:00:05Z"));
  record(b.post_id, "linkedin", { status: "failed", attempts: 3, error: "HTTP 422 duplicate content" }, new Date("2027-01-06T09:00:05Z"));
  record("acme/file-is-gone", "bluesky", { status: "published", url: "https://bsky.example/2" }, new Date("2027-01-01T00:00:00Z"));
  const { json } = await call("list_published");
  assert.deepEqual(json.results.map((r: Json) => [r.post_id, r.status, r.url, r.reason ?? null, r.first_line]), [
    [b.post_id, "failed", null, "HTTP 422 duplicate content", "Second"],
    [a.post_id, "published", "https://linkedin.example/1", null, "First"],
    ["acme/file-is-gone", "published", "https://bsky.example/2", null, null],
  ]);
  assert.equal((await call("list_published", { account_id: "acme/bluesky" })).json.total, 1);
  assert.equal((await call("list_published", { from: "2027-01-05T00:00:00Z", to: "2027-01-06T00:00:00Z" })).json.total, 1);
  const one = await call("list_published", { limit: 1 });
  const two = await call("list_published", { limit: 1, cursor: one.json.next_cursor });
  assert.equal(two.json.results[0].post_id, a.post_id);
});

test("list_attention explains what went wrong, and a cancelled post leaves the list", async (t) => {
  const { call, schedule, record, other } = await setup(t);
  const failed = await schedule();
  const unclear = await schedule({ scheduled_at: "2027-01-06T09:00:00Z" });
  record(failed.post_id, "linkedin", { status: "failed", attempts: 1, permanent: true, error: "HTTP 422 duplicate" });
  record(unclear.post_id, "linkedin", { status: "uncertain", error: "timed out" });
  const { json } = await call("list_attention");
  assert.deepEqual(json.items.map((i: Json) => [i.post_id, i.kind, i.needs_action, i.reason]), [
    [failed.post_id, "failed", true, "HTTP 422 duplicate"],
    [unclear.post_id, "uncertain", true, "timed out"],
  ]);
  assert.deepEqual((await other("list_attention")).json.items, []);
  assert.equal((await call("get_post", { post_id: failed.post_id })).json.accounts[0].status, "failed");
  assert.ok((await call("delete_post", { post_id: failed.post_id })).ok);
  assert.equal((await call("list_attention")).json.items.length, 1);
});

test("list_attention lists a post that names no account", async (t) => {
  const { root, call } = await setup(t);
  mkdirSync(join(root, "posts"), { recursive: true });
  writeFileSync(join(root, "posts", "nowhere.md"), "---\nat: 2027-01-05 09:00\nchannels: []\n---\n\nHi\n");
  const { json } = await call("list_attention");
  assert.deepEqual(json.items.map((i: Json) => [i.post_id, i.account_id, i.kind]), [["acme/nowhere", null, "blocked"]]);
});

test("a draft doesn't take a slot", async (t) => {
  const { root, schedule } = await setup(t);
  mkdirSync(join(root, "posts"), { recursive: true });
  writeFileSync(join(root, "posts", "draft.md"), "---\nat: 2027-01-05 09:00\nstatus: draft\nchannels: [linkedin]\n---\n\nDraft\n");
  await schedule();
});

test("an unexpected error is logged, not shown", async (t) => {
  const { root, call, log } = await setup(t);
  mkdirSync(join(root, ".postline"), { recursive: true });
  writeFileSync(join(root, ".postline", "ledger.json"), "{broken");
  const res = await call("list_published");
  assert.ok(!res.ok && /unexpected error/.test(res.text) && !res.text.includes(root), res.text);
  assert.ok(log.some((l) => l.includes("could not parse ledger")));
});

test("media URLs can't reach private addresses", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "172.31.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "fd00::1", "fe80::1", "2002:7f00:1::", "64:ff9b::7f00:1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.ok(isPublicAddress("8.8.8.8") && isPublicAddress("2606:4700::1111"));
  for (const url of ["http://example.com/a.png", "https://127.0.0.1/", "https://2130706433/", "https://[::1]/", "https://example.com:8080/", "https://u:p@example.com/", "file:///etc/passwd", "nope"]) {
    assert.throws(() => checkUrl(url), MediaError, url);
  }
  // A name that resolves to this machine is caught when connecting.
  await assert.rejects(fetchPublic("https://localhost/a.png", 1000), /not a public address/);
});

test("image headers are read for PNG and JPEG only", () => {
  assert.equal(inspectImage(PNG)?.mime, "image/png");
  const jpeg = Buffer.from("ffd8ffe000104a46494600010100000100010000ffc0000b080020004001011100", "hex");
  assert.deepEqual(inspectImage(jpeg), { mime: "image/jpeg", width: 64, height: 32 });
  assert.equal(inspectImage(Buffer.from("GIF89a")), undefined);
  assert.equal(inspectImage(Buffer.from("ffd8ffe00010", "hex")), undefined);
});

test("end to end: upload, schedule, publish to a mock account, and read back the result", async (t) => {
  const received: Json[] = [];
  let answer = 200;
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      received.push(JSON.parse(body));
      res.writeHead(answer, { "Content-Type": "application/json" });
      res.end(answer === 200 ? '{"id":"42","url":"https://social.example/posts/42"}' : '{"error":"text is not allowed"}');
    });
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  t.after(() => receiver.close());
  const { port } = receiver.address() as AddressInfo;
  const { root, state, call } = await setup(t, { channels: `  mock: { type: webhook, url: "http://127.0.0.1:${port}/" }`, rules: "publish: { maxAttempts: 1 }" });
  const publish = async () => {
    const cfg = loadConfig(root);
    await publishDue(cfg, loadPosts(cfg), new Ledger(cfg.stateDir), {
      now: state.now, dryRun: false, catchUp: false, deps: { env: {}, fetch: globalThis.fetch, root }, renderer: () => { throw new Error("no card"); }, log: () => {},
    });
  };

  const { json: media } = await call("upload_media", { filename: "a.png", mime_type: "image/png", data_base64: PNG.toString("base64"), alt_text: "A dot" });
  const [account] = (await call("list_accounts")).json.accounts;
  const good = (await call("schedule_post", { account_id: account.account_id, text: "It works #CI", scheduled_at: SLOT, media_ids: [media.media_id] })).json.post;
  const bad = (await call("schedule_post", { account_id: account.account_id, text: "Rejected", scheduled_at: "2027-01-05T10:00:00-05:00" })).json.post;

  await publish();
  assert.equal(received.length, 0); // nothing is due yet

  state.now = new Date("2027-01-05T14:01:00Z");
  await publish();
  await publish();
  assert.equal(received.length, 1);
  assert.equal(received[0].text, "It works #CI");
  assert.equal(received[0].image.base64, PNG.toString("base64"));

  answer = 422;
  state.now = new Date("2027-01-05T15:01:00Z");
  await publish();

  const { json } = await call("list_published");
  const byId = Object.fromEntries(json.results.map((r: Json) => [r.post_id, r]));
  assert.equal(byId[good.post_id].status, "published");
  assert.equal(byId[good.post_id].url, "https://social.example/posts/42");
  assert.equal(byId[bad.post_id].status, "failed");
  assert.match(byId[bad.post_id].reason, /text is not allowed/);
  assert.equal((await call("list_scheduled")).json.total, 0);
  assert.match((await call("delete_post", { post_id: good.post_id })).text, /already_sent/);
});
