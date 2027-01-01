import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { Config } from "./config.js";
import { type Post, textFor } from "./content.js";
import { type Entry, Ledger } from "./ledger.js";
import { lint } from "./lint.js";
import { createAdapter, DeliveryUncertainError, PublishError, type AdapterDeps, type MediaInput } from "./adapters/index.js";
import type { Renderer } from "./render/png.js";
import type { Library } from "./library.js";
import { firstLine } from "./text.js";

export interface PublishOptions {
  now: Date;
  dryRun: boolean;
  catchUp: boolean;
  prepareOnly?: boolean;
  resumePrepared?: boolean;
  only?: string;
  deps: AdapterDeps;
  renderer: () => Renderer;
  /** Local graphics library. Publishing never fails because of it. */
  library?: Library;
  log: (line: string) => void;
}

export interface Outcome {
  post: string;
  channel: string;
  result: "prepared" | "published" | "dry-run" | "failed" | "uncertain" | "skipped" | "blocked" | "waiting";
  detail?: string;
}

export function duePairs(cfg: Config, posts: Post[], ledger: Ledger, now: Date, only?: string) {
  const pairs: { post: Post; channel: string }[] = [];
  for (const post of posts) {
    if (post.status !== "ready" || !post.when) continue;
    if (only && post.id !== only) continue;
    if (post.when.getTime() > now.getTime()) continue;
    for (const channel of post.channels) {
      const e = ledger.get(post.id, channel);
      if (e?.status === "published" || e?.status === "skipped") continue;
      pairs.push({ post, channel });
    }
  }
  return pairs.sort((a, b) => a.post.when!.getTime() - b.post.when!.getTime());
}

async function mediaFor(post: Post, opts: PublishOptions, cache: Map<string, MediaInput | undefined>) {
  if (cache.has(post.id)) return cache.get(post.id);
  let media: MediaInput | undefined;
  const alt = post.alt ?? (post.card ? post.card.headline.join(" ") : firstLine(post.body));
  if (post.image) {
    const ext = extname(post.image).toLowerCase();
    if (ext !== ".png" && ext !== ".jpg" && ext !== ".jpeg") throw new Error(`${post.id}: image must be PNG or JPEG`);
    const bytes = readFileSync(post.image);
    media = { bytes, mime: ext === ".png" ? "image/png" : "image/jpeg", alt };
    if (opts.library && !opts.dryRun) {
      try {
        opts.library.saveImageFile(post, post.image, createHash("sha256").update(bytes).digest("hex"));
      } catch (error) {
        opts.log(`! ${post.id}: could not copy image to the library: ${(error as Error).message}`);
      }
    }
  } else if (post.card) {
    const r = await opts.renderer().render(post);
    media = { bytes: readFileSync(r.file), mime: r.mime, alt, width: r.width, height: r.height };
  }
  cache.set(post.id, media);
  return media;
}

const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** When to try a failed post again, or undefined when it has used up its attempts. */
export function nextAttempt(cfg: Config, attempts: number, now: Date, limits: { retryAt?: Date | undefined; retryBefore?: number | undefined } = {}): Date | undefined {
  if (attempts >= cfg.publish.maxAttempts) return undefined;
  const t = now.getTime();
  const backoff = Math.min(cfg.publish.retryMinutes * 60_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
  const asked = limits.retryAt?.getTime() ?? 0;
  let at = Math.max(t + backoff, asked);
  // Past this deadline a retry could post twice, so don't back off beyond it.
  // If the platform wants a longer wait than that, no safe retry is left: wait for
  // the deadline, when the next run hands the post to a person.
  if (limits.retryBefore !== undefined && at >= limits.retryBefore) {
    at = asked >= limits.retryBefore ? limits.retryBefore : Math.max(asked, t + Math.max(0, limits.retryBefore - t) / 2);
  }
  return new Date(at);
}

/** Adapters prefix errors with the channel name; the log line already shows it. */
function withoutChannel(message: string, channel: string): string {
  return message.startsWith(`${channel}: `) ? message.slice(channel.length + 2) : message;
}

export async function publishDue(cfg: Config, posts: Post[], ledger: Ledger, opts: PublishOptions): Promise<Outcome[]> {
  // The run's clock: starts at opts.now (which --now and tests set) and moves with real time.
  const startedAt = Date.now();
  const clock = (): Date => new Date(opts.now.getTime() + (Date.now() - startedAt));
  const outcomes: Outcome[] = [];
  const broken = new Set(lint(cfg, posts).filter((f) => f.severity === "error").map((f) => f.post.id));
  const media = new Map<string, MediaInput | undefined>();

  for (const { post, channel } of duePairs(cfg, posts, ledger, opts.now, opts.only)) {
    const tag = `${post.id} -> ${channel}`;
    const entry = ledger.get(post.id, channel);

    if (opts.resumePrepared && entry?.status !== "attempting") continue;
    if (!opts.resumePrepared && entry?.status === "attempting") {
      // A previous run started this and never recorded the result. It may have
      // gone out. Don't guess; a human checks and runs `postline retry`.
      outcomes.push({ post: post.id, channel, result: "blocked", detail: "previous attempt did not finish, check the channel then run postline retry" });
      opts.log(`! ${tag}: previous attempt did not finish; check ${channel} and run "postline retry ${post.id} ${channel}"`);
      continue;
    }
    if (entry?.status === "uncertain") {
      outcomes.push({ post: post.id, channel, result: "blocked", detail: `may have gone out: ${entry.error}` });
      opts.log(`! ${tag}: last attempt may have gone out; check ${channel}, then run "postline mark ${post.id} ${channel} published" or "postline retry ${post.id} ${channel}"`);
      continue;
    }
    if (entry?.status === "failed" && entry.retryBefore && opts.now.getTime() >= Date.parse(entry.retryBefore)) {
      // The last failure was unclear, and the network has forgotten the key that
      // made retrying safe. Retrying now could post twice.
      const message = `${entry.error ?? "unclear failure"}; too late to retry safely (after ${entry.retryBefore})`;
      if (!opts.dryRun) {
        ledger.set(post.id, channel, { status: "uncertain", error: message }, opts.now);
        ledger.save();
      }
      outcomes.push({ post: post.id, channel, result: "blocked", detail: `may have gone out: ${message}` });
      opts.log(`! ${tag}: last attempt may have gone out and can no longer be retried safely; check ${channel}, then run "postline mark" or "postline retry"`);
      continue;
    }
    if (entry?.status === "failed" && entry.attempts >= cfg.publish.maxAttempts) {
      const reason = withoutChannel(entry.error ?? "unknown error", channel);
      outcomes.push({ post: post.id, channel, result: "blocked", detail: `gave up after ${entry.attempts} attempts: ${reason}` });
      opts.log(`! ${tag}: gave up after ${entry.attempts} attempts (${reason}); fix it, then run "postline retry ${post.id} ${channel}"`);
      continue;
    }
    if (entry?.status === "failed" && entry.permanent) {
      const reason = withoutChannel(entry.error ?? "unknown error", channel);
      outcomes.push({ post: post.id, channel, result: "blocked", detail: `not retrying: ${reason}` });
      opts.log(`! ${tag}: not retrying, the answer won't change (${reason}); fix it, then run "postline retry ${post.id} ${channel}"`);
      continue;
    }
    if (broken.has(post.id)) {
      outcomes.push({ post: post.id, channel, result: "blocked", detail: "post has lint errors" });
      opts.log(`! ${tag}: has lint errors, not publishing`);
      continue;
    }
    if (entry?.status === "failed" && entry.nextAttemptAt && opts.now.getTime() < Date.parse(entry.nextAttemptAt)) {
      outcomes.push({ post: post.id, channel, result: "waiting", detail: `retry at ${entry.nextAttemptAt}` });
      opts.log(`- ${tag}: failed ${entry.attempts} time${entry.attempts === 1 ? "" : "s"}, trying again after ${entry.nextAttemptAt}`);
      continue;
    }
    const lateBy = (opts.now.getTime() - post.when!.getTime()) / 60_000;
    if (!entry && lateBy > cfg.publish.lateMinutes && !opts.catchUp) {
      outcomes.push({ post: post.id, channel, result: "skipped", detail: `${Math.round(lateBy)} min late` });
      opts.log(`- ${tag}: ${Math.round(lateBy)} min past its slot, skipping (use --catch-up to send anyway)`);
      if (!opts.dryRun) {
        ledger.set(post.id, channel, { status: "skipped", error: "late" }, opts.now);
        ledger.save();
      }
      continue;
    }

    const chCfg = cfg.channels[channel];
    if (!chCfg) continue; // lint already flagged it
    const text = textFor(post, channel);

    if (opts.prepareOnly) {
      ledger.set(post.id, channel, { status: "attempting" }, opts.now);
      ledger.save();
      outcomes.push({ post: post.id, channel, result: "prepared" });
      opts.log(`> ${tag}: prepared; persist the ledger before sending`);
      continue;
    }

    if (opts.dryRun) {
      const img = await mediaFor(post, opts, media);
      opts.log(`~ ${tag}: would publish ${text.length} chars${img ? ` + image (${Math.round(img.bytes.length / 1024)} KB)` : ""}`);
      outcomes.push({ post: post.id, channel, result: "dry-run" });
      continue;
    }

    // Render before marking the attempt: a card that fails to render was
    // certainly not sent. It still counts towards maxAttempts, so a card that
    // can never render stops retrying instead of failing on every run.
    let image: MediaInput | undefined;
    try {
      image = await mediaFor(post, opts, media);
    } catch (err) {
      const message = withoutChannel((err as Error).message, channel);
      // A prepared entry already counted this attempt.
      const attempts = (entry?.attempts ?? 0) + (opts.resumePrepared ? 0 : 1);
      const next = nextAttempt(cfg, attempts, clock(), { retryBefore: entry?.retryBefore ? Date.parse(entry.retryBefore) : undefined });
      ledger.set(post.id, channel, { status: "failed", error: message, attempts, ...(next ? { nextAttemptAt: next.toISOString() } : {}) }, new Date());
      ledger.save();
      outcomes.push({ post: post.id, channel, result: "failed", detail: message });
      opts.log(`x ${tag}: ${message}`);
      continue;
    }

    if (!opts.resumePrepared) {
      ledger.set(post.id, channel, { status: "attempting" }, opts.now);
      ledger.save();
    }
    const pending = ledger.get(post.id, channel)?.retryBefore;
    try {
      const adapter = createAdapter(channel, chCfg, opts.deps);
      const res = await adapter.publish({
        post,
        channel,
        text,
        ...(image === undefined ? {} : { image }),
        attemptStartedAt: clock(),
        ...(pending ? { retryBefore: new Date(pending) } : {}),
        now: clock,
      });
      ledger.set(post.id, channel, { status: "published", remoteId: res.id, ...(res.url === undefined ? {} : { url: res.url }) }, new Date());
      outcomes.push({ post: post.id, channel, result: "published", detail: res.url ?? res.id });
      opts.log(`+ ${tag}: ${res.url ?? res.id}`);
      if (res.warning) opts.log(`! ${tag}: ${res.warning}`);
      try {
        opts.library?.recordPublished(post.id, {
          channel,
          at: new Date().toISOString(),
          remoteId: res.id,
          ...(res.url === undefined ? {} : { url: res.url }),
        });
      } catch (error) {
        opts.log(`! ${tag}: published, but the library note failed: ${(error as Error).message}`);
      }
    } catch (err) {
      const message = withoutChannel((err as Error).message, channel);
      if (err instanceof DeliveryUncertainError) {
        ledger.set(post.id, channel, { status: "uncertain", error: message }, new Date());
        outcomes.push({ post: post.id, channel, result: "uncertain", detail: message });
        opts.log(`? ${tag}: ${message}; check ${channel}, then run "postline mark" or "postline retry"`);
      } else {
        const retryBefore = err instanceof PublishError ? err.retryBefore : undefined;
        // An earlier unclear send's deadline still binds if it comes first.
        const binding = retryBefore && pending ? Math.min(retryBefore.getTime(), Date.parse(pending)) : retryBefore?.getTime();
        if (binding !== undefined && clock().getTime() >= binding) {
          // Retrying would no longer be safe, so this is as unclear as any other.
          ledger.set(post.id, channel, { status: "uncertain", error: `${message} (it may have gone out)` }, new Date());
          outcomes.push({ post: post.id, channel, result: "uncertain", detail: message });
          opts.log(`? ${tag}: ${message}; it may have gone out. Check ${channel}, then run "postline mark" or "postline retry"`);
          ledger.save();
          continue;
        }
        const failure: Partial<Entry> & { status: "failed" } = { status: "failed", error: message };
        if (retryBefore) failure.retryBefore = retryBefore.toISOString();
        if (err instanceof PublishError && err.unclear) failure.unclear = true;
        if (err instanceof PublishError && err.permanent) failure.permanent = true;
        else {
          const next = nextAttempt(cfg, ledger.get(post.id, channel)?.attempts ?? 1, clock(), {
            retryAt: err instanceof PublishError ? err.retryAt : undefined,
            retryBefore: binding ?? (pending ? Date.parse(pending) : undefined),
          });
          if (next) failure.nextAttemptAt = next.toISOString();
        }
        ledger.set(post.id, channel, failure, new Date());
        outcomes.push({ post: post.id, channel, result: "failed", detail: message });
        opts.log(`x ${tag}: ${message}`);
      }
    }
    ledger.save();
  }
  return outcomes;
}
