import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { attention, commandsFor } from "../src/attention.js";
import { runDoctor } from "../src/doctor.js";
import { Ledger, mayHaveGoneOut } from "../src/ledger.js";
import { nextAttempt, publishDue, type PublishOptions } from "../src/publish.js";
import { config, post } from "./helpers.js";

const PAGES = { company: { type: "linkedin", organization: "1001" }, studio: { type: "linkedin", organization: "1002" } };
const env = { LINKEDIN_ACCESS_TOKEN: "secret-token", BLUESKY_IDENTIFIER: "me.example", BLUESKY_APP_PASSWORD: "pw" };
const T = (time: string) => `2026-10-27T${time}Z`;

function opts(fetchImpl: typeof fetch, now: string, extra: Partial<PublishOptions> = {}): PublishOptions {
  return {
    now: new Date(now),
    dryRun: false,
    catchUp: false,
    deps: { env, fetch: fetchImpl, root: "/", requestTimeoutMs: 50, pollMs: 1 },
    renderer: () => {
      throw new Error("no renderer in tests");
    },
    log: () => {},
    ...extra,
  };
}

interface Call {
  url: string;
  method: string;
  body: string;
}

function fake(handler: (url: string, init?: RequestInit) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "" });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { f, calls, sent: () => calls.filter((c) => c.url.endsWith("/rest/posts")) };
}

const created = (id = "urn:li:share:1") => new Response(null, { status: 201, headers: { "x-restli-id": id } });

/** LinkedIn with an image that reports these statuses in turn. */
function linkedInWithImage(statuses: Array<string | number>) {
  return fake((url) => {
    if (url.includes("initializeUpload")) return Response.json({ value: { uploadUrl: "https://upload.example/1", image: "urn:li:image:A" } });
    if (url === "https://upload.example/1") return new Response(null, { status: 201 });
    if (url.includes("/rest/images/")) {
      const s = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      return typeof s === "number" ? new Response("no", { status: s }) : Response.json({ status: s });
    }
    return created();
  });
}

function single(front = "", body?: string) {
  const cfg = config({ channels: { linkedin: { type: "linkedin", organization: "42" } } });
  return { cfg, p: post(cfg, `id: p1\nat: 2026-10-27 09:00\nchannels: [linkedin]${front}`, body), ledger: new Ledger(cfg.stateDir) };
}

function withImage() {
  const s = single();
  const file = join(s.cfg.root, "a.png");
  writeFileSync(file, Buffer.from([137, 80, 78, 71]));
  return { ...s, p: post(s.cfg, `id: p1\nat: 2026-10-27 09:00\nchannels: [linkedin]\nimage: ${file}\nalt: a chart`) };
}

test("two LinkedIn pages each get the post under their own organization URN", async () => {
  const cfg = config({ channels: PAGES });
  const p = post(cfg, "id: p1\nat: 2026-10-27 09:00\nchannels: [company, studio]");
  const { f, sent } = fake(() => created());
  const out = await publishDue(cfg, [p], new Ledger(cfg.stateDir), opts(f, T("13:05:00")));
  assert.deepEqual(out.map((o) => o.result), ["published", "published"]);
  assert.deepEqual(sent().map((c) => JSON.parse(c.body).author), ["urn:li:organization:1001", "urn:li:organization:1002"]);
});

test("a LinkedIn post waits until its image is ready", async () => {
  const { cfg, p, ledger } = withImage();
  const { f, calls, sent } = linkedInWithImage(["WAITING_UPLOAD", "PROCESSING", "AVAILABLE"]);
  const out = await publishDue(cfg, [p], ledger, opts(f, T("13:05:00")));
  assert.equal(out[0]!.result, "published");
  assert.equal(calls.filter((c) => c.url.includes("/rest/images/urn")).length, 3);
  assert.deepEqual(JSON.parse(sent()[0]!.body).content, { media: { id: "urn:li:image:A", altText: "a chart" } });
});

test("a LinkedIn image that fails or never finishes processing stops the post", async () => {
  for (const status of ["PROCESSING_FAILED", "PROCESSING"]) {
    const { cfg, p, ledger } = withImage();
    const { f, sent } = linkedInWithImage([status]);
    const out = await publishDue(cfg, [p], ledger, opts(f, T("13:05:00")));
    assert.equal(out[0]!.result, "failed");
    assert.equal(Boolean(ledger.get("p1", "linkedin")?.permanent), status === "PROCESSING_FAILED");
    assert.equal(sent().length, 0);
  }
});

test("a token that may not read images back still posts", async () => {
  const { cfg, p, ledger } = withImage();
  const { f } = linkedInWithImage([403]);
  assert.equal((await publishDue(cfg, [p], ledger, opts(f, T("13:05:00"))))[0]!.result, "published");
});

test("a rejected post keeps the platform's reason and is not retried", async () => {
  const { cfg, p, ledger } = single();
  const { f, calls } = fake(() => Response.json({ message: "Content is a duplicate of urn:li:share:7", status: 422 }, { status: 422 }));
  await publishDue(cfg, [p], ledger, opts(f, T("13:05:00")));
  const entry = new Ledger(cfg.stateDir).get("p1", "linkedin")!;
  assert.equal(entry.status, "failed");
  assert.equal(entry.permanent, true);
  assert.equal(entry.error, "create post failed: HTTP 422 Content is a duplicate of urn:li:share:7");
  const again = await publishDue(cfg, [p], new Ledger(cfg.stateDir), opts(f, T("15:00:00")));
  assert.equal(again[0]!.result, "blocked");
  assert.equal(calls.length, 1);
});

test("a retry waits for its backoff, which doubles", async () => {
  const { cfg, p, ledger } = single();
  const { f, calls } = fake(() => new Response("slow down", { status: 429 }));
  await publishDue(cfg, [p], ledger, opts(f, T("13:05:00")));
  const wait = Date.parse(ledger.get("p1", "linkedin")!.nextAttemptAt!) - Date.parse(T("13:05:00"));
  assert.ok(wait >= 5 * 60_000 && wait < 5 * 60_000 + 5000);
  const early = await publishDue(cfg, [p], ledger, opts(f, T("13:07:00")));
  assert.equal(early[0]!.result, "waiting");
  assert.equal(calls.length, 1);

  const now = new Date(T("13:00:00"));
  const minutes = [1, 2, 3, 20].map((n) => (nextAttempt({ ...cfg, publish: { ...cfg.publish, maxAttempts: 99 } }, n, now)!.getTime() - now.getTime()) / 60_000);
  assert.deepEqual(minutes, [5, 10, 20, 360]);
  assert.equal(nextAttempt(cfg, cfg.publish.maxAttempts, now), undefined);
  // Never back off past the time a retry stops being safe.
  assert.ok(nextAttempt(cfg, 1, now, { retryBefore: now.getTime() + 60_000 })!.getTime() < now.getTime() + 60_000);
  // The platform asks for a longer wait than is safe: wait for the deadline, when it goes to a person.
  const deadline = now.getTime() + 60_000;
  assert.equal(nextAttempt(cfg, 1, now, { retryBefore: deadline, retryAt: new Date(deadline + 1) })!.getTime(), deadline);
});

test("a platform's Retry-After wins over a shorter backoff", async () => {
  const { cfg, p, ledger } = single();
  const { f } = fake(() => new Response("slow down", { status: 429, headers: { "retry-after": "3600" } }));
  await publishDue(cfg, [p], ledger, opts(f, new Date().toISOString(), { catchUp: true }));
  const wait = Date.parse(ledger.get("p1", "linkedin")!.nextAttemptAt!) - Date.now();
  assert.ok(wait > 55 * 60_000 && wait <= 61 * 60_000);
});

test("HTTP 408 on the create call is uncertain: the server only stopped waiting", async () => {
  const { cfg, p, ledger } = single();
  const { f } = fake(() => new Response("", { status: 408 }));
  assert.equal((await publishDue(cfg, [p], ledger, opts(f, T("13:05:00"))))[0]!.result, "uncertain");
});

test("an unclear Bluesky send is marked as such through later failures", async () => {
  const cfg = config({ channels: { bluesky: { type: "bluesky" } } });
  const p = post(cfg, "id: p1\nat: 2026-10-27 09:00\nchannels: [bluesky]");
  const ledger = new Ledger(cfg.stateDir);
  let down = false;
  const { f } = fake((url) => {
    if (down) return new Response("down", { status: 503 });
    if (url.endsWith("createSession")) return Response.json({ accessJwt: "j", did: "did:plc:me", handle: "me.example" });
    if (url.includes("getRecord")) return Response.json({ error: "RecordNotFound" }, { status: 400 });
    throw new TypeError("socket hang up");
  });
  await publishDue(cfg, [p], ledger, opts(f, T("13:05:00")));
  assert.equal(ledger.get("p1", "bluesky")?.unclear, true);
  down = true;
  await publishDue(cfg, [p], ledger, opts(f, T("13:20:00")));
  const entry = new Ledger(cfg.stateDir).get("p1", "bluesky")!;
  assert.equal(entry.attempts, 2);
  assert.ok(mayHaveGoneOut(entry));
});

test("retry sends a post that was reviewed long after its slot, and refuses a published one", async () => {
  const { cfg, p, ledger } = single();
  const broken = fake(() => new Response("bad gateway", { status: 502 }));
  await publishDue(cfg, [p], ledger, opts(broken.f, T("13:05:00")));
  assert.equal(ledger.retry("p1", "linkedin"), "queued");
  const ok = fake(() => created());
  const out = await publishDue(cfg, [p], ledger, opts(ok.f, "2026-10-28T09:00:00Z"));
  assert.equal(out[0]!.result, "published");
  assert.equal(ledger.retry("p1", "linkedin"), "published");
  assert.equal(ledger.retry("nope", "linkedin"), "missing");
  assert.equal(ledger.reset("nope", "linkedin"), false);
});

test("attention lists every kind of problem, those needing a person first", () => {
  const cfg = config({ channels: { linkedin: { type: "linkedin", organization: "42" } }, rules: { allowEmoji: false }, publish: { maxAttempts: 3 } });
  const at = (id: string, time: string, body?: string) => post(cfg, `id: ${id}\nat: 2026-10-27 ${time}\nchannels: [linkedin]`, body);
  const posts = [
    at("sent", "08:00"), at("unsure", "08:10"), at("died", "08:20"), at("gaveup", "08:30"), at("rejected", "08:40"), at("again", "08:50"),
    at("late", "04:00"), at("dropped", "08:55"), at("emoji", "20:00", "launch 🚀"), at("ignored", "08:05"), at("later", "20:30"),
  ];
  const ledger = new Ledger(cfg.stateDir);
  const now = new Date(T("13:05:00"));
  ledger.set("sent", "linkedin", { status: "published", remoteId: "1" }, now);
  ledger.set("unsure", "linkedin", { status: "uncertain", error: "HTTP 502", attempts: 1 }, now);
  ledger.set("died", "linkedin", { status: "attempting" }, now);
  ledger.set("gaveup", "linkedin", { status: "failed", error: "HTTP 429", attempts: 3 }, now);
  ledger.set("rejected", "linkedin", { status: "failed", error: "HTTP 422 too long", attempts: 1, permanent: true }, now);
  ledger.set("again", "linkedin", { status: "failed", error: "HTTP 429", attempts: 1, nextAttemptAt: T("13:10:00") }, now);
  ledger.set("late", "linkedin", { status: "skipped", error: "late" }, now);
  ledger.set("dropped", "linkedin", { status: "skipped", error: "marked by hand" }, now);

  const items = attention(cfg, posts, ledger, now);
  assert.deepEqual(Object.fromEntries(items.map((i) => [i.post, i.kind])), {
    unsure: "uncertain", died: "interrupted", gaveup: "failed", rejected: "failed", again: "retrying", late: "missed", emoji: "blocked", ignored: "overdue",
  });
  assert.equal(items.at(-1)!.post, "again");
  assert.ok(items.slice(0, -1).every((i) => i.needsAction));
  const rejected = items.find((i) => i.post === "rejected")!;
  assert.equal(rejected.error, "HTTP 422 too long");
  assert.equal(rejected.platform, "linkedin");
  assert.match(commandsFor(items.find((i) => i.post === "unsure")!).join("\n"), /look for the post[^]*postline mark unsure linkedin published[^]*postline retry unsure linkedin/);
});

test("a send in progress in another live process is not reported as stuck", () => {
  const { cfg, p, ledger } = single();
  const now = new Date(T("13:05:00"));
  ledger.set("p1", "linkedin", { status: "attempting" }, now);
  mkdirSync(cfg.stateDir, { recursive: true });
  // The test runner that started this process is alive.
  writeFileSync(join(cfg.stateDir, "publish.lock"), JSON.stringify({ pid: process.ppid, host: hostname(), since: now.toISOString() }));
  assert.deepEqual(attention(cfg, [p], ledger, now), []);
});

test("doctor says whether the token's owner may post on the page", async () => {
  const { cfg, p } = single();
  const check = async (acl: Response) => {
    const { f, calls } = fake((url) => (url.includes("organizationAcls") ? acl : Response.json({ elements: [] })));
    const checks = await runDoctor({ cfg, posts: [p], now: new Date(T("08:00:00")), env, version: "0", fetch: f });
    assert.ok(calls.every((c) => c.method === "GET"));
    assert.ok(!JSON.stringify(checks).includes("secret-token"));
    return checks.find((c) => c.area === "linkedin" && /page 42/.test(c.message))!;
  };
  const acl = (role: string, org = "42") => Response.json({ elements: [{ organization: `urn:li:organization:${org}`, role, state: "APPROVED" }] });
  assert.match((await check(acl("ADMINISTRATOR"))).message, /role ADMINISTRATOR on page 42/);
  assert.equal((await check(acl("ANALYST"))).level, "error");
  assert.equal((await check(acl("ADMINISTRATOR", "7"))).level, "error");
  assert.match((await check(new Response("", { status: 403 }))).message, /could not be confirmed/);
});

test("attention covers posts without channels, and leaves withdrawn posts alone unless they may be live", () => {
  const cfg = config({ channels: { linkedin: { type: "linkedin", organization: "42" } } });
  const ledger = new Ledger(cfg.stateDir);
  const now = new Date(T("13:05:00"));
  ledger.set("gone", "linkedin", { status: "failed", error: "HTTP 429", attempts: 1 }, now);
  ledger.set("gone-unclear", "linkedin", { status: "failed", error: "timed out", attempts: 1, unclear: true }, now);
  const nowhere = post(cfg, "id: nowhere\nat: 2026-10-27 20:00\nchannels: []");
  const items = attention(cfg, [nowhere], ledger, now);
  assert.deepEqual(items.map((i) => [i.post, i.channel, i.kind]).sort(), [["gone-unclear", "linkedin", "uncertain"], ["nowhere", "", "blocked"]]);
});

test("an unreadable Bluesky reply still counts as a possible send", async () => {
  const cfg = config({ channels: { bluesky: { type: "bluesky" } } });
  const p = post(cfg, "id: p1\nat: 2026-10-27 09:00\nchannels: [bluesky]");
  const ledger = new Ledger(cfg.stateDir);
  const { f } = fake((url) => {
    if (url.endsWith("createSession")) return Response.json({ accessJwt: "j", did: "did:plc:me", handle: "me.example" });
    if (url.includes("getRecord")) return Response.json({ error: "RecordNotFound" }, { status: 400 });
    return Response.json(null);
  });
  await publishDue(cfg, [p], ledger, opts(f, T("13:05:00")));
  assert.equal(ledger.get("p1", "bluesky")?.unclear, true);
});
