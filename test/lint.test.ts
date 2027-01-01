import { test } from "node:test";
import assert from "node:assert/strict";
import { lint } from "../src/lint.js";
import { config, post } from "./helpers.js";

const rules = (cfgRules: Record<string, unknown>) => config({ rules: cfgRules });

test("clean post passes", () => {
  const cfg = config();
  assert.deepEqual(lint(cfg, [post(cfg, "at: 2026-10-27 09:00\nchannels: [linkedin]")]), []);
});

test("flags hashtags, emoji, links, banned phrases and encoding", () => {
  const cfg = rules({ maxHashtags: 1, allowEmoji: false, allowedLinkDomains: ["test.example"], bannedPhrases: ["game-changer"] });
  const p = post(
    cfg,
    "at: 2026-10-27 09:00\nchannels: [linkedin]",
    "A game-changer 🚀 \u00e2\u20ac\u0153really\nsee other.com/x and test.example/ok\n#a #b",
  );
  const got = lint(cfg, [p]).map((f) => f.rule).sort();
  assert.deepEqual(got, ["banned-phrase", "emoji", "encoding", "hashtags", "link-domain"]);
});

test("enforces per-channel length and suggests a variant", () => {
  const cfg = config();
  const long = `Short hook.\n${"x".repeat(300)}`;
  const [f] = lint(cfg, [post(cfg, "at: 2026-10-27 09:00\nchannels: [bluesky]", long)]);
  assert.equal(f?.rule, "too-long");
  assert.match(f!.message, /variants\.bluesky/);
  const ok = post(cfg, `at: 2026-10-27 09:00\nchannels: [bluesky]\nvariants:\n  bluesky: short`, long);
  assert.deepEqual(lint(cfg, [ok]), []);
});

test("catches slot collisions, unknown channels and duplicate ids", () => {
  const cfg = config();
  const a = post(cfg, "id: a\nat: 2026-10-27 09:00\nchannels: [linkedin]", "x", "/x/a.md");
  const b = post(cfg, "id: b\nat: 2026-10-27 09:00\nchannels: [linkedin, x]", "x", "/x/b.md");
  const c = post(cfg, "id: a\nat: 2026-10-28 09:00\nchannels: [linkedin]", "x", "/x/c.md");
  const got = lint(cfg, [a, b, c]).map((f) => f.rule).sort();
  assert.deepEqual(got, ["duplicate-id", "slot-collision", "unknown-channel"]);
});

test("drafts are not checked for content rules", () => {
  const cfg = rules({ requireImage: true });
  assert.deepEqual(lint(cfg, [post(cfg, "status: draft", "")]), []);
});

test("warns on repeated topics inside the cooldown", () => {
  const cfg = rules({ topicCooldownDays: 7 });
  const a = post(cfg, "id: a\nat: 2026-10-27 09:00\ntopic: rag", "x", "/x/a.md");
  const b = post(cfg, "id: b\nat: 2026-10-30 09:00\ntopic: RAG", "x", "/x/b.md");
  const c = post(cfg, "id: c\nat: 2026-11-20 09:00\ntopic: rag", "x", "/x/c.md");
  const got = lint(cfg, [a, b, c]).filter((f) => f.rule === "topic-repeat");
  assert.deepEqual(got.map((f) => f.post.id), ["b"]);
});

test("requires an image when configured", () => {
  const cfg = rules({ requireImage: true });
  const [f] = lint(cfg, [post(cfg, "at: 2026-10-27 09:00")]);
  assert.equal(f?.rule, "no-image");
});

test("rejects lists numbered with slashes when configured", () => {
  const cfg = rules({ allowSlashLists: false });
  const at = "at: 2026-10-27 09:00\nchannels: [linkedin]";
  const found = (front: string, body: string) => lint(cfg, [post(cfg, front, body)]).filter((f) => f.rule === "slash-list");
  const [f] = found(at, "Three checks.\n\n1 // Read\n2 // Write");
  assert.equal(f?.severity, "error");
  assert.match(f!.message, /"1 \/\/"; write numbered lists as "1\."/);
  assert.equal(found(at, "Checks.\n  12// Read").length, 1);
  assert.equal(found(`${at}\nvariants:\n  linkedin: |-\n    Hi.\n    3 // Variant`, "Fine.").length, 1);
  assert.equal(found(`${at}\ncard:\n  headline: [Steps]\n  items: ["1 // Read"]`, "Fine.").length, 1);
  assert.deepEqual(found(at, "Checks.\n1. Read\n2. Use a // b\nhttps://test.example/1\n\n3\n// not a list"), []);
  const relaxed = config();
  assert.deepEqual(lint(relaxed, [post(relaxed, at, "1 // Read")]), []);
});

test("warns about wording that goes stale unless the post is timely", () => {
  const cfg = rules({ stalePhrases: ["today", "this week", "season's greetings"] });
  const at = "at: 2026-10-27 09:00\nchannels: [linkedin]";
  const found = (front: string, body: string) => lint(cfg, [post(cfg, front, body)]).filter((f) => f.rule === "stale-wording");
  const [f] = found(at, "Today we ship.\nMore this\nweek.");
  assert.equal(f?.severity, "warn");
  assert.match(f!.message, /^"today", "this week" will read wrong/);
  assert.equal(found(at, "Season\u2019s greetings.").length, 1);
  assert.equal(found(`${at}\ncard:\n  headline: [Out today]`, "Fine.").length, 1);
  assert.deepEqual(found(`${at}\ntimely: true`, "Today we ship."), []);
  assert.deepEqual(found(at, "USAToday wrote this weekend: test.example/today/x"), []);
});

test("stale wording is matched inside one piece of text, including card numbers", () => {
  const cfg = rules({ stalePhrases: ["this week", "2026", "true", "a | b"] });
  const at = "at: 2026-10-27 09:00\nchannels: [linkedin]";
  const found = (front: string, body: string) => lint(cfg, [post(cfg, front, body)]).filter((f) => f.rule === "stale-wording");
  assert.deepEqual(found(at, "Read this https://test.example/a week after week."), []);
  assert.deepEqual(found(at, "Plan a https://test.example/x b."), []);
  assert.deepEqual(found(`${at}\ncard:\n  headline: [Week one]`, "Read this"), []);
  assert.deepEqual(found(`${at}\nvariants:\n  linkedin: Week one`, "Read this"), []);
  assert.equal(found(`${at}\ncard:\n  headline: [Hi]\n  data: {active: true}`, "Fine.").length, 1);
  assert.equal(found(`${at}\ncard:\n  headline: [Hi]\n  data: {year: 2026}`, "Fine.").length, 1);
});

test("timely must be a boolean", () => {
  const cfg = config();
  const got = lint(cfg, [post(cfg, "at: 2026-10-27 09:00\nchannels: [linkedin]\ntimely: soon")]);
  assert.deepEqual(got.map((f) => f.message), ["timely must be true or false"]);
});
