import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Ledger } from "../src/ledger.js";
import { ProjectTools, ToolError } from "../src/mcp/project-tools.js";
import { redact } from "../src/mcp/stdio.js";
import { tmp } from "./helpers.js";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const NOW = "2026-10-27T13:05:00Z"; // Tue 09:05 in New York

const CONFIG = `brand: { name: Test Co }
timezone: America/New_York
schedule: { weekStartsOn: tue, days: [tue, thu], times: ["09:00", "15:00"] }
library: { enabled: false }
channels:
  linkedin: { type: linkedin, organization: "1" }
  bluesky: { type: bluesky }
rules: { maxHashtags: 1, bannedPhrases: [synergy] }
`;

interface Setup {
  config?: string;
  posts?: Record<string, string>;
  now?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

function project(setup: Setup = {}) {
  const root = tmp();
  writeFileSync(join(root, "postline.config.yaml"), setup.config ?? CONFIG);
  for (const [name, source] of Object.entries(setup.posts ?? {})) {
    const file = join(root, "posts", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  const clock = { now: setup.now ?? NOW };
  const tools = new ProjectTools({
    cwd: root,
    env: setup.env ?? {},
    fetch: setup.fetch ?? ((async () => assert.fail("no network in this test")) as unknown as typeof fetch),
    now: () => new Date(clock.now),
  });
  const ledger = (): Ledger => new Ledger(tools.config().stateDir);
  const setLedger = (id: string, channel: string, entry: Parameters<Ledger["set"]>[2]): void => {
    const l = ledger();
    l.set(id, channel, entry);
    l.save();
  };
  return { root, tools, ledger, setLedger, clock, read: (name: string) => readFileSync(join(root, "posts", name), "utf8") };
}

const md = (front: string, body = "Hello.") => `---\n${front}\n---\n\n${body}\n`;
const linkedInPost = (at: string, extra = "") => md(`at: ${at}\nchannels: [linkedin]${extra}`);
const refuses = (work: () => unknown, pattern: RegExp) =>
  assert.rejects(async () => work(), (error: Error) => {
    assert.ok(error instanceof ToolError, String(error.stack));
    assert.match(error.message, pattern);
    return true;
  });

function fakeLinkedIn(status = 201, body: string | null = null) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(String(url));
    return new Response(body, { status, headers: { "x-restli-id": "urn:li:share:1" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

// --- status, brief, list_posts, get_post ---

test("status shows slots, posts outside the schedule and ledger state", () => {
  const p = project({
    posts: {
      "2026-10-27/a.md": linkedInPost("2026-10-27 09:00"),
      "2026-10-27/odd.md": linkedInPost("2026-10-28 11:30", "\nstatus: draft"),
      "2026-11-03/later.md": linkedInPost("2026-11-03 09:00"),
    },
  });
  p.setLedger("a", "linkedin", { status: "published", url: "https://example.test/1" });
  const week = p.tools.status();
  assert.deepEqual([week.from, week.to], ["2026-10-27", "2026-11-02"]);
  assert.deepEqual(week.calendar.map((r) => [r.at, r.posts.map((x) => x.id)]), [
    ["2026-10-27T09:00:00-04:00", ["a"]],
    ["2026-10-27T15:00:00-04:00", []],
    ["2026-10-28T11:30:00-04:00", ["odd"]],
    ["2026-10-29T09:00:00-04:00", []],
    ["2026-10-29T15:00:00-04:00", []],
  ]);
  assert.equal(week.calendar[2]!.outside_schedule, true);
  assert.equal(week.calendar[0]!.posts[0]!.ledger.linkedin!.status, "published");
  assert.equal(week.calendar[2]!.posts[0]!.ledger.linkedin!.status, "draft");
  assert.equal(p.tools.status({ from: "2026-10-27", to: "2026-11-09" }).calendar.length, 9);
  assert.throws(() => p.tools.status({ from: "2026-10-27", to: "2026-10-01" }), /is after/);
  assert.throws(() => p.tools.status({ from: "2026-02-31" }), /not a date/);
});

test("brief is the CLI's brief", () => {
  const p = project({ posts: { "a.md": linkedInPost("2026-11-03 09:00", "\ntopic: launch") } });
  const run = spawnSync(process.execPath, [cli, "brief", "--week", "2026-11-03", "--cwd", p.root], { encoding: "utf8" });
  assert.equal(p.tools.brief({ week: "2026-11-03" }), run.stdout);
  assert.match(run.stdout, /3 of 4 slots need copy/);
});

test("list_posts filters by date, state and text, and pages", () => {
  const p = project({
    posts: {
      "a.md": linkedInPost("2026-10-27 09:00"),
      "b.md": md("at: 2026-10-29 09:00\nchannels: [linkedin]\ntopic: Pricing", "Body B"),
      "idea.md": md("status: draft", "No time yet"),
    },
  });
  p.setLedger("a", "linkedin", { status: "failed", error: "HTTP 400" });
  const found = (input: Parameters<typeof p.tools.listPosts>[0]) => p.tools.listPosts(input).posts.map((x) => x.id);
  assert.deepEqual(found({}), ["a", "b", "idea"]);
  assert.deepEqual(found({ from: "2026-10-28" }), ["b"]);
  assert.deepEqual(found({ status: "draft" }), ["idea"]);
  assert.deepEqual(found({ status: "failed" }), ["a"]);
  assert.deepEqual(found({ status: "queued" }), ["b"]);
  assert.deepEqual(found({ query: "pricing" }), ["b"]);
  const page = p.tools.listPosts({ limit: 2 });
  assert.deepEqual([page.total, page.next_offset], [3, 2]);
  assert.deepEqual(found({ limit: 2, offset: 2 }), ["idea"]);
});

test("get_post returns front matter, body and lint results", async () => {
  const p = project({ posts: { "a.md": md("at: 2026-10-27 09:00\nchannels: [linkedin]\ntimely: true", "Real synergy.") } });
  const post = p.tools.getPost("a");
  assert.equal(post.body, "Real synergy.");
  assert.deepEqual(post.front_matter, { at: "2026-10-27 09:00", channels: ["linkedin"], timely: true });
  assert.deepEqual(post.lint.map((f) => f.rule), ["banned-phrase"]);
  await refuses(() => p.tools.getPost("nope"), /no post "nope"/);
});

// --- write_post ---

test("write_post creates a draft where postline plan would", async () => {
  const p = project();
  const out = await p.tools.writePost({ at: "2026-10-29T13:00:00Z", body: "Line one.\r\n\r\nLine two." });
  assert.equal(out.created, true);
  assert.equal(out.post.file, join("posts", "2026-10-27", "2026-10-29-0900.md"));
  assert.equal(p.read("2026-10-27/2026-10-29-0900.md"), "---\nat: 2026-10-29 09:00\nstatus: draft\nchannels:\n  - linkedin\n  - bluesky\n---\n\nLine one.\n\nLine two.\n");
  assert.match(out.notes.join(" "), /draft/);
});

test("write_post follows a flat folder and takes an id, card and variants", async () => {
  const p = project({ posts: { "old.md": linkedInPost("2026-10-20 09:00") } });
  const out = await p.tools.writePost({
    id: "launch",
    at: "2026-10-29 09:00",
    channels: ["linkedin", "bluesky"],
    topic: "launch",
    status: "ready",
    card: { headline: ["We launched"] },
    body: "We launched.",
    variants: { bluesky: "Launched." },
  });
  assert.equal(out.post.file, join("posts", "launch.md"));
  assert.deepEqual(out.lint, []);
  assert.deepEqual(out.notes, []);
});

test("write_post updates only what it is given", async () => {
  const p = project({
    posts: { "a.md": md("at: 2026-10-29 09:00 # keep\nchannels: [linkedin, bluesky]\ntimely: true\ntopic: old\nvariants: { bluesky: Short }", "Old.") },
  });
  const out = await p.tools.writePost({ id: "a", body: "New.", topic: null });
  assert.equal(out.created, false);
  assert.match(p.read("a.md"), /# keep/);
  assert.deepEqual(out.post.front_matter, { at: "2026-10-29 09:00", channels: ["linkedin", "bluesky"], timely: true, variants: { bluesky: "Short" } });
  assert.match(out.notes.join(" "), /bluesky still uses its own text/);
});

test("write_post refuses a taken slot unless forced, and lint then accepts it", async () => {
  const p = project({ posts: { "a.md": linkedInPost("2026-10-29 09:00"), "b.md": md("at: 2026-10-29 15:00\nchannels: [linkedin]\nstatus: draft") } });
  const input = { id: "c", at: "2026-10-29 09:00", body: "Second.", status: "ready" as const };
  await refuses(() => p.tools.writePost(input), /Slot taken: linkedin already has the post "a"/);
  await refuses(() => p.tools.writePost({ ...input, at: "2026-10-29 15:00" }), /the draft "b"/);
  assert.equal(existsSync(join(p.root, "posts", "c.md")), false);

  const other = await p.tools.writePost({ ...input, channels: ["bluesky"] });
  assert.equal(other.created, true);
  await refuses(() => p.tools.writePost({ id: "c", channels: ["bluesky", "linkedin"] }), /Slot taken/);

  const forced = await p.tools.writePost({ id: "c", channels: ["linkedin"], force: true });
  assert.equal((forced.post.front_matter as Record<string, unknown>).sharedSlot, true);
  assert.deepEqual(p.tools.lint().findings.filter((f) => f.severity === "error"), []);
  // Editing the text later needs no second force; moving away drops the flag.
  await p.tools.writePost({ id: "c", body: "Edited." });
  const moved = await p.tools.writePost({ id: "c", at: "2026-11-05 09:00" });
  assert.equal("sharedSlot" in (moved.post.front_matter as object), false);
});

test("write_post never edits a post that is or may be live", async () => {
  const p = project({ posts: { "a.md": linkedInPost("2026-10-27 09:00") } });
  const before = p.read("a.md");
  for (const entry of [{ status: "published", url: "https://example.test/1" }, { status: "attempting" }, { status: "uncertain" }, { status: "failed", retryBefore: NOW }] as const) {
    p.setLedger("a", "linkedin", entry);
    await refuses(() => p.tools.writePost({ id: "a", body: "Changed.", force: true }), entry.status === "published" ? /already published on linkedin/ : /may already be live/);
  }
  assert.equal(p.read("a.md"), before);
});

test("write_post won't reuse an id the ledger knows, or accept bad input", async () => {
  const p = project();
  p.setLedger("gone", "linkedin", { status: "published" });
  const base = { at: "2026-10-29 09:00", body: "x" };
  await refuses(() => p.tools.writePost({ ...base, id: "gone" }), /ledger already has an entry/);
  await refuses(() => p.tools.writePost({ ...base, id: "../evil" }), /id must start with/);
  await refuses(() => p.tools.writePost({ ...base, channels: ["x"] }), /Unknown channel x.*linkedin, bluesky/);
  await refuses(() => p.tools.writePost({ ...base, at: "tomorrow" }), /invalid datetime/);
  await refuses(() => p.tools.writePost({ id: "new", body: "x" }), /needs both at and body/);
});

test("write_post won't change a post after an unclear Bluesky send, until retry clears it", async () => {
  const p = project({ posts: { "a.md": md("at: 2026-10-27 09:00\nchannels: [bluesky]") } });
  p.setLedger("a", "bluesky", { status: "failed", attempts: 1, error: "HTTP 502", unclear: true });
  await refuses(() => p.tools.writePost({ id: "a", at: "2026-10-29 09:00" }), /may already be live/);
  await p.tools.retry({ id: "a", confirmed_not_live: true });
  assert.equal((await p.tools.writePost({ id: "a", at: "2026-10-29 09:00" })).created, false);
});

// --- lint, render ---

test("lint checks the whole project but reports only the ids asked for", async () => {
  const p = project({ posts: { "a.md": linkedInPost("2026-10-27 09:00"), "b.md": linkedInPost("2026-10-27 09:00"), "c.md": md("at: 2026-10-29 09:00\nchannels: [linkedin]", "#a #b") } });
  const b = p.tools.lint({ ids: ["b"] });
  assert.deepEqual([b.posts, b.errors, b.findings[0]!.rule], [1, 1, "slot-collision"]);
  assert.equal(p.tools.lint().errors, 2);
  await refuses(() => p.tools.lint({ ids: ["zzz"] }), /no post "zzz"/);
});

test("render explains what it skips, without starting a browser", async () => {
  const p = project({ posts: { "a.md": linkedInPost("2026-10-27 09:00"), "d.md": linkedInPost("2026-10-29 09:00", "\nstatus: draft\ncard: { headline: [Hi] }") } });
  assert.deepEqual((await p.tools.render()).skipped.map((s) => s.id), ["d"]);
  assert.deepEqual((await p.tools.render({ ids: ["a"] })).skipped, [{ id: "a", reason: "has no card" }]);
});

// --- publish, retry, mark ---

const TOKEN = { LINKEDIN_ACCESS_TOKEN: "secret-token-value" };

test("publish is a dry run unless told otherwise, then returns ledger entries", async () => {
  const api = fakeLinkedIn();
  const p = project({ env: TOKEN, fetch: api.f, posts: { "a.md": linkedInPost("2026-10-27 09:00"), "b.md": linkedInPost("2026-10-29 09:00") } });
  const dry = await p.tools.publish();
  assert.deepEqual(dry.outcomes.map((o) => [o.post, o.result]), [["a", "dry-run"]]);
  assert.equal("ledger" in dry, false);
  assert.deepEqual([api.calls.length, p.ledger().all().length], [0, 0]);

  const real = await p.tools.publish({ dry_run: false });
  assert.equal(real.ledger![0]!.status, "published");
  assert.equal(real.ledger![0]!.remoteId, "urn:li:share:1");
  assert.match(real.notes.join(" "), /Commit and push/);
  assert.equal(api.calls.length, 1);
  assert.equal((await p.tools.publish({ dry_run: false })).outcomes.length, 0);
  assert.equal(api.calls.length, 1);
});

test("publish keeps the lint gate and refuses to start without tokens", async () => {
  const broken = project({ env: TOKEN, posts: { "a.md": md("at: 2026-10-27 09:00\nchannels: [linkedin]", "synergy") } });
  const out = await broken.tools.publish({ dry_run: false });
  assert.deepEqual(out.outcomes.map((o) => [o.result, o.detail]), [["blocked", "post has lint errors"]]);

  const p = project({ posts: { "a.md": linkedInPost("2026-10-27 09:00") } });
  await refuses(() => p.tools.publish({ dry_run: false }), /LINKEDIN_ACCESS_TOKEN not set/);
  assert.deepEqual(p.ledger().all(), []);
  assert.match((await p.tools.publish()).notes.join(" "), /would be refused/);
});

test("retry never clears a published post, and needs a check when it may be live", async () => {
  const p = project({ posts: { "a.md": md("at: 2026-10-27 09:00\nchannels: [linkedin, bluesky]") } });
  await refuses(() => p.tools.retry({ id: "a" }), /nothing to retry/);
  p.setLedger("a", "linkedin", { status: "published" });
  p.setLedger("a", "bluesky", { status: "uncertain", error: "timed out" });
  await refuses(() => p.tools.retry({ id: "a", channel: "linkedin" }), /post it twice/);
  await refuses(() => p.tools.retry({ id: "a" }), /may already be live on bluesky/);
  assert.equal(p.ledger().get("a", "bluesky")?.status, "uncertain");
  const out = await p.tools.retry({ id: "a", confirmed_not_live: true });
  assert.deepEqual([out.channel, out.cleared.status], ["bluesky", "uncertain"]);
  assert.notEqual(p.ledger().get("a", "bluesky")?.status, "uncertain");
  assert.equal(p.ledger().get("a", "linkedin")?.status, "published");
});

test("mark records an outcome and won't undo a published one", async () => {
  const p = project({ posts: { "a.md": md("at: 2026-10-27 09:00\nchannels: [linkedin, bluesky]") } });
  await refuses(() => p.tools.mark({ id: "a", state: "published" }), /Say which one/);
  p.setLedger("a", "linkedin", { status: "uncertain" });
  const out = await p.tools.mark({ id: "a", state: "published", url: "https://example.test/1" });
  assert.deepEqual([out.channel, out.entry.status, out.entry.url], ["linkedin", "published", "https://example.test/1"]);
  await refuses(() => p.tools.mark({ id: "a", channel: "linkedin", state: "skipped" }), /can't be marked skipped/);
  await refuses(() => p.tools.mark({ id: "a", channel: "x", state: "skipped" }), /does not go to "x"/);
});

test("redact hides secrets in every form they can take in a result", () => {
  const secret = 'a"b/c+d';
  assert.equal(redact(`${JSON.stringify({ e: secret })} ${encodeURIComponent(secret)}`, [secret]), '{"e":"[hidden]"} [hidden]');
});

// --- the real command, over stdin and stdout ---

test("a client can plan, write, check and publish through postline mcp", { timeout: 60_000 }, async () => {
  const received: string[] = [];
  const hook = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      received.push((JSON.parse(body) as { text: string }).text);
      // A careless receiver that echoes its own address and our secret.
      if (received.length > 1) return void res.writeHead(400).end(`bad request to ${hookUrl} signed with hook-secret-value`);
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"id":"w1","url":"https://example.test/w1"}');
    });
  });
  await new Promise<void>((done) => hook.listen(0, "127.0.0.1", done));
  const hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/private-path`;
  // A day either side, so the test also passes when it runs across midnight.
  const today = new Date().toISOString().slice(0, 10);
  const p = project({
    config: `brand: { name: E2E }\ntimezone: UTC\nschedule: { weekStartsOn: mon, days: [mon], times: ["09:00"] }\nlibrary: { enabled: false }\nchannels: { hook: { type: webhook, url: "${hookUrl}" } }\n`,
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", "--cwd", p.root],
    env: { PATH: process.env.PATH ?? "", HOME: p.root, POSTLINE_WEBHOOK_SECRET: "hook-secret-value" },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "1" });
  const raw = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: res.content[0]!.text, isError: Boolean(res.isError) };
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await raw(name, args);
    assert.equal(res.isError, false, res.text);
    return JSON.parse(res.text) as Record<string, any>;
  };
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["brief", "get_post", "lint", "list_posts", "mark", "publish", "render", "retry", "status", "write_post"]);
    assert.ok(tools.every((t) => (t.description ?? "").length > 80));

    assert.match((await raw("brief")).text, /# E2E: posts for/);
    // Just past midnight UTC "now" is still a minute that has passed.
    const at = new Date(Date.now() - 60_000).toISOString().slice(0, 16).replace("T", " ");
    await call("write_post", { id: "one", at, body: "First.", status: "ready" });
    await call("write_post", { id: "two", at: new Date(Date.now() - 120_000).toISOString(), body: "Second.", status: "ready" });
    assert.equal((await call("lint")).errors, 0);
    assert.equal((await call("list_posts", { status: "queued" })).total, 2);

    assert.equal((await call("publish")).dry_run, true);
    assert.deepEqual(received, []);
    const sent = await call("publish", { dry_run: false, id: "one" });
    assert.equal(sent.ledger[0].url, "https://example.test/w1");
    assert.deepEqual(received, ["First."]);
    const edit = await raw("write_post", { id: "one", body: "Changed." });
    assert.equal(edit.isError, true);
    assert.match(edit.text, /already published/);

    const failed = await raw("publish", { dry_run: false });
    assert.match(failed.text, /"failed"/);
    assert.match(failed.text, /\[hidden\]/);
    assert.doesNotMatch(failed.text, /hook-secret-value|private-path/);
    assert.equal((await call("retry", { id: "two" })).cleared.status, "failed");
    await call("mark", { id: "two", state: "skipped" });
    assert.equal((await call("get_post", { id: "two" })).ledger.hook.status, "skipped");
    assert.ok((await call("status", { from: addDay(today, -1), to: addDay(today, 1) })).calendar.length >= 1);

    const typo = await raw("write_post", { id: "three", at, body: "x", image: "a.png" }).catch((e: Error) => ({ text: e.message, isError: true }));
    assert.equal(typo.isError, true);
  } finally {
    await client.close();
    hook.closeAllConnections();
    hook.close();
  }
});

function addDay(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

test("postline mcp exits with a clear message outside a project", () => {
  const run = spawnSync(process.execPath, [cli, "mcp", "--cwd", tmp()], { encoding: "utf8", input: "" });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /config/);
});

test("closing the client in the middle of a send still records the result", { timeout: 30_000 }, async () => {
  let arrived = (): void => {};
  const request = new Promise<void>((done) => (arrived = done));
  const hook = createServer((_req, res) => {
    arrived();
    setTimeout(() => res.writeHead(200).end(), 300);
  });
  await new Promise<void>((done) => hook.listen(0, "127.0.0.1", done));
  const at = new Date(Date.now() - 60_000).toISOString().slice(0, 16).replace("T", " ");
  const p = project({
    config: `brand: { name: E2E }\ntimezone: UTC\nschedule: { weekStartsOn: mon, days: [mon], times: ["09:00"] }\nlibrary: { enabled: false }\nchannels: { hook: { type: webhook, url: "http://127.0.0.1:${(hook.address() as AddressInfo).port}/" } }\n`,
    posts: { "a.md": md(`at: ${at}`) },
  });
  const child = spawn(process.execPath, [cli, "mcp", "--cwd", p.root], { stdio: ["pipe", "ignore", "ignore"] });
  const exited = new Promise((done) => child.once("exit", done));
  const send = (message: object): void => void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "publish", arguments: { dry_run: false } } });
  await request;
  child.stdin.end();
  await exited;
  hook.close();
  assert.equal(p.ledger().get("a", "hook")?.status, "published");
});
