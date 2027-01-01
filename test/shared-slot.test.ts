import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { postsInSlot, slotsBetween, slotsForWeek, weekOf } from "../src/calendar.js";
import { editPostSource, parsePost, splitFrontMatter } from "../src/content.js";
import { lint } from "../src/lint.js";
import { withStateLock, LockedError } from "../src/lock.js";
import { parseAt, toZonedIso } from "../src/time.js";
import { config, post, tmp } from "./helpers.js";

const at = "at: 2026-10-27 09:00\nchannels: [linkedin]";
const collisions = (cfg: ReturnType<typeof config>, posts: ReturnType<typeof post>[]) =>
  lint(cfg, posts).filter((f) => f.rule === "slot-collision").map((f) => f.post.id);

test("sharedSlot lets one post share a slot without hiding other collisions", () => {
  const cfg = config();
  const a = post(cfg, `id: a\n${at}`, "A", "/x/a.md");
  const b = post(cfg, `id: b\n${at}\nsharedSlot: true`, "B", "/x/b.md");
  const c = post(cfg, `id: c\n${at}`, "C", "/x/c.md");
  assert.deepEqual(collisions(cfg, [a, b]), []);
  assert.deepEqual(collisions(cfg, [b, a]), []);
  assert.deepEqual(collisions(cfg, [a, b, c]), ["c"]);
});

test("postsInSlot finds drafts too, and only on the same channel", () => {
  const cfg = config();
  const draft = post(cfg, `id: d\nstatus: draft\n${at}`);
  assert.deepEqual(postsInSlot([draft], ["linkedin"], draft.when!), [draft]);
  assert.deepEqual(postsInSlot([draft], ["bluesky"], draft.when!), []);
});

test("weekOf returns the posting week a date is in, and slotsBetween spans weeks", () => {
  const cfg = config(); // weeks start on Tuesday
  assert.equal(weekOf(cfg, "2026-10-27"), "2026-10-27");
  assert.equal(weekOf(cfg, "2026-11-02"), "2026-10-27");
  assert.equal(weekOf(cfg, "2026-11-03"), "2026-11-03");
  assert.equal(slotsBetween(cfg, "2026-10-27", "2026-11-09").length, slotsForWeek(cfg, "2026-10-27").length * 2);
});

test("editPostSource keeps comments and fields it doesn't know", () => {
  const src = "---\nat: 2026-10-27 09:00 # the slot\ntimely: true\ntopic: old\n---\n\nOld body.\n";
  const out = editPostSource(src, { front: { topic: null, status: "ready" }, body: "New body." });
  assert.match(out, /# the slot/);
  assert.deepEqual(splitFrontMatter(out).data, { at: "2026-10-27 09:00", timely: true, status: "ready" });
  assert.match(out, /\n\nNew body\.\n$/);
  assert.match(editPostSource("", { front: { at: "2026-10-27 09:00" }, body: "Hi" }), /^---\nat: 2026-10-27 09:00\n---\n\nHi\n$/);
});

test("at accepts an ISO time with an offset", () => {
  const cfg = config();
  assert.equal(parseAt("2026-10-27T13:00Z", cfg.timezone).getTime(), parseAt("2026-10-27 09:00", cfg.timezone).getTime());
  assert.equal(toZonedIso(new Date("2026-10-27T13:00:00Z"), cfg.timezone), "2026-10-27T09:00:00-04:00");
  assert.equal(parsePost("---\nat: 2026-10-27T09:00-04:00\n---\n\nx\n", "/x/p.md", cfg).when?.toISOString(), "2026-10-27T13:00:00.000Z");
});

test("a busy lock can be waited for, and the work runs once", async () => {
  const dir = tmp();
  let release = (): void => {};
  const held = withStateLock(dir, () => new Promise<void>((done) => (release = done)));
  await assert.rejects(withStateLock(dir, async () => {}), LockedError);
  let runs = 0;
  const waiting = withStateLock(dir, async () => void runs++, { waitMs: 5_000 });
  setTimeout(release, 150);
  await Promise.all([held, waiting]);
  assert.equal(runs, 1);
});

test("postline retry reports an entry that doesn't exist", () => {
  const dir = tmp();
  mkdirSync(join(dir, "posts"));
  writeFileSync(join(dir, "postline.config.yaml"), "brand: { name: T }\ntimezone: UTC\nschedule: { weekStartsOn: mon, days: [mon], times: ['09:00'] }\nchannels: { archive: { type: files, dir: archive } }\n");
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
  const run = spawnSync(process.execPath, [cli, "retry", "nope", "archive", "--cwd", dir], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /no ledger entry for nope on archive/);
});

test("a lock that needs removing by hand is reported at once", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "publish.lock"), JSON.stringify({ pid: 1, host: `not-${hostname()}`, since: new Date().toISOString() }));
  const started = Date.now();
  await assert.rejects(withStateLock(dir, async () => {}, { waitMs: 10_000 }), LockedError);
  assert.ok(Date.now() - started < 3_000);
});

test("posts seconds apart share a slot", () => {
  const cfg = config();
  const a = post(cfg, "id: a\nat: 2026-10-27T13:00:10Z\nchannels: [linkedin]", "A", "/x/a.md");
  const b = post(cfg, "id: b\nat: 2026-10-27T13:00:40.5Z\nchannels: [linkedin]", "B", "/x/b.md");
  assert.deepEqual(collisions(cfg, [a, b]), ["b"]);
});

test("editPostSource leaves a body and block text it wasn't asked to change", () => {
  const src = "---\nat: 2026-10-27 09:00\nnote: |+\n  keep\n\n---\n\n\n  Body.  \n\n";
  assert.equal(editPostSource(src, { front: { topic: "x" } }), "---\nat: 2026-10-27 09:00\nnote: |+\n  keep\n\ntopic: x\n---\n\n\n  Body.  \n\n");
});
