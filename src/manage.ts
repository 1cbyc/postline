import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { LOCK_WAIT_MS } from "./actions.js";
import { MAX_BLOB } from "./adapters/bluesky.js";
import { attention, type AttentionItem } from "./attention.js";
import { postsInSlot } from "./calendar.js";
import { loadConfig, type ChannelConfig, type Config } from "./config.js";
import { editPostSource, loadPosts, parsePost, splitFrontMatter, textFor, type Post } from "./content.js";
import { Ledger, mayHaveGoneOut, type Entry } from "./ledger.js";
import { lint } from "./lint.js";
import { LockedError, publishRunning, withStateLock } from "./lock.js";
import { toZonedIso } from "./time.js";

// Scheduling operations on one postline project, for callers that aren't a
// person with an editor (today: the MCP server). Posts stay Markdown files and
// outcomes stay in the ledger, so the CLI, the daemon and git see the same thing.

export type ManageCode =
  | "not_found"
  | "slot_taken"
  | "rejected"
  | "in_past"
  | "already_sent"
  | "needs_review"
  | "cancelled"
  | "nothing_to_change"
  | "needs_new_time"
  | "busy"
  | "locked";

/** A refusal the caller can act on. The message is written to be shown as is. */
export class ManageError extends Error {
  constructor(
    readonly code: ManageCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * scheduled: waiting for its time. due: its time has passed and the publisher hasn't run yet.
 * blocked: lint errors stop it from being sent. retrying: failed, will be tried again.
 * sending: a publish run has it right now. failed: gave up. needs_review: it may have gone out; a person has to check.
 */
export type DeliveryStatus =
  | "draft"
  | "scheduled"
  | "due"
  | "blocked"
  | "sending"
  | "retrying"
  | "failed"
  | "needs_review"
  | "published"
  | "skipped";

const PENDING = new Set<DeliveryStatus>(["scheduled", "due", "blocked", "retrying"]);

export interface Delivery {
  channel: string;
  platform: ChannelConfig["type"] | undefined;
  status: DeliveryStatus;
  text: string;
  entry?: Entry;
}

export interface ManagedPost {
  post: Post;
  deliveries: Delivery[];
  /** Lint errors: reasons this post will not be sent as it stands. */
  errors: string[];
  warnings: string[];
}

export interface PostImage {
  /** Becomes the file name, so it must be unique to the content. */
  id: string;
  mime: "image/png" | "image/jpeg";
  bytes: Buffer;
  alt?: string;
}

export interface ScheduleInput {
  channel: string;
  text: string;
  when: Date;
  /** Called only when a new post is made, so a retry works after the upload has expired. */
  image?: () => PostImage | undefined;
  force?: boolean;
  idempotencyKey?: string;
}

export interface UpdateInput {
  text?: string;
  when?: Date;
  /** null removes the image. */
  image?: PostImage | null;
  force?: boolean;
}

const MCP_DIR = "mcp";
const CANCELLED_DIR = "_cancelled";

const toMinute = (date: Date): Date => new Date(Math.floor(date.getTime() / 60_000) * 60_000);
const utc = (date: Date): string => date.toISOString().replace(".000Z", "Z");

function entryStatus(cfg: Config, entry: Entry, broken: boolean): DeliveryStatus {
  if (entry.status === "published" || entry.status === "skipped") return entry.status;
  if (entry.status === "attempting" && publishRunning(cfg.stateDir)) return "sending";
  if (mayHaveGoneOut(entry)) return "needs_review";
  return entry.permanent || entry.attempts >= cfg.publish.maxAttempts ? "failed" : broken ? "blocked" : "retrying";
}

function statusOf(cfg: Config, post: Post, entry: Entry | undefined, broken: boolean, now: Date): DeliveryStatus {
  if (entry) return entryStatus(cfg, entry, broken);
  if (post.status === "draft") return "draft";
  if (broken) return "blocked";
  return post.when && post.when.getTime() > now.getTime() ? "scheduled" : "due";
}

/** Write through a dot-file so a reader never sees half a post. */
function writeAtomic(file: string, data: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

interface Snapshot {
  posts: Post[];
  ledger: Ledger;
  views: ManagedPost[];
}

export class Manager {
  readonly cfg: Config;

  constructor(
    root: string,
    private readonly clock: () => Date = () => new Date(),
    private readonly lockWaitMs = LOCK_WAIT_MS,
  ) {
    this.cfg = loadConfig(root);
  }

  list(): ManagedPost[] {
    return this.snapshot().views;
  }

  /** Posts still waiting to go out, on `channel` when given. Drafts aren't scheduled. */
  scheduled(channel?: string): ManagedPost[] {
    return this.list().filter((v) => v.post.when && v.deliveries.some((d) => (!channel || d.channel === channel) && PENDING.has(d.status)));
  }

  get(id: string): ManagedPost {
    const found = this.list().find((v) => v.post.id === id);
    if (found) return found;
    throw this.missing(id);
  }

  /** Every recorded outcome, newest first, including posts whose file is gone. */
  outcomes(): { postId: string; channel: string; status: DeliveryStatus; entry: Entry; view: ManagedPost | undefined }[] {
    const { ledger, views } = this.snapshot();
    const byId = new Map(views.map((v) => [v.post.id, v]));
    return ledger
      .all()
      .map(([key, entry]) => {
        const [postId, channel] = key.split("::") as [string, string];
        const view = byId.get(postId);
        return { postId, channel, status: entryStatus(this.cfg, entry, (view?.errors.length ?? 0) > 0), entry, view };
      })
      .sort((a, b) => Date.parse(b.entry.updatedAt) - Date.parse(a.entry.updatedAt) || a.postId.localeCompare(b.postId) || a.channel.localeCompare(b.channel));
  }

  async schedule(input: ScheduleInput): Promise<{ view: ManagedPost; created: boolean }> {
    const channel = this.cfg.channels[input.channel];
    if (!channel) throw new ManageError("not_found", `There is no account "${input.channel}".`);
    const when = toMinute(input.when);
    return this.locked(() => {
      const { posts } = this.snapshot();
      if (input.idempotencyKey !== undefined) {
        const earlier = this.byIdempotencyKey(input.channel, input.idempotencyKey);
        if (earlier?.cancelled) {
          throw new ManageError("cancelled", `That idempotency_key was used for post ${earlier.id}, which has been cancelled. Use a new key to schedule it again.`, { post: earlier.id });
        }
        if (earlier) return { view: this.get(earlier.id), created: false };
      }
      this.assertFuture(when);
      if (!input.force) this.assertSlotFree(posts, [input.channel], when);

      const stamp = utc(when).replace(/[-:]/g, "").slice(0, 13);
      const id = `${stamp}-${input.channel.slice(0, 40)}-${randomBytes(4).toString("hex")}`;
      const file = join(this.cfg.postsDir, MCP_DIR, `${id}.md`);
      const upload = input.image?.();
      const image = upload ? this.placeImage(file, upload) : undefined;
      const source = editPostSource("", {
        front: {
          at: utc(when),
          status: "ready",
          channels: [input.channel],
          ...(image ? { image: image.path } : {}),
          ...(upload?.alt ? { alt: upload.alt } : {}),
          ...(input.force ? { sharedSlot: true } : {}),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        body: input.text.replace(/\r\n?/g, "\n"),
      });
      try {
        const candidate = parsePost(source, file, this.cfg);
        this.assertSendable([...posts, candidate], candidate);
        writeAtomic(file, source);
      } catch (error) {
        image?.undo();
        throw error;
      }
      return { view: this.get(id), created: true };
    });
  }

  async update(id: string, input: UpdateInput): Promise<ManagedPost> {
    if (input.text === undefined && input.when === undefined && input.image === undefined) {
      throw new ManageError("nothing_to_change", "Nothing to change: pass text, media_ids or scheduled_at.");
    }
    return this.locked(() => {
      const { posts, ledger, views } = this.snapshot();
      const view = views.find((v) => v.post.id === id);
      if (!view) throw this.missing(id);
      this.assertNotSent(view, "changed");
      const { post } = view;
      const when = input.when ? toMinute(input.when) : undefined;
      const moved = when !== undefined && when.getTime() !== post.when?.getTime();

      // A failed or skipped send starts over, and only makes sense with a time still to come.
      const settled = view.deliveries.filter((d) => d.entry);
      if (when) this.assertFuture(when);
      else if (settled.length > 0 && (!post.when || post.when.getTime() <= this.clock().getTime())) {
        throw new ManageError("needs_new_time", `Post ${id} ${settled[0]!.status === "skipped" ? "was skipped" : "failed"} and its time has passed. Pass a new scheduled_at as well, so the changed post is sent.`);
      }
      const others = posts.filter((p) => p !== post);
      if (moved && !input.force) this.assertSlotFree(others, post.channels, when);

      const front: Record<string, unknown> = {};
      if (when) front.at = utc(when);
      if (moved || input.force) front.sharedSlot = input.force ? true : null;
      // With one account, text set for just that account would hide the new text.
      if (input.text !== undefined && post.channels.length === 1) front.variants = null;
      const image = input.image ? this.placeImage(post.file, input.image) : undefined;
      if (image) {
        front.image = image.path;
        front.alt = input.image?.alt ?? null;
      } else if (input.image === null) {
        front.image = null;
        front.alt = null;
      }

      const source = editPostSource(readFileSync(post.file, "utf8"), {
        front,
        ...(input.text === undefined ? {} : { body: input.text.replace(/\r\n?/g, "\n") }),
      });
      try {
        const candidate = parsePost(source, post.file, this.cfg);
        this.assertSendable([...others, candidate], candidate);
        writeAtomic(post.file, source);
      } catch (error) {
        image?.undo();
        throw error;
      }
      // After the file: a crash in between leaves the old outcome, never a resend of the old text.
      if (settled.length > 0) {
        for (const d of settled) ledger.reset(id, d.channel);
        ledger.save();
      }
      const next = this.get(id);
      const own = input.text === undefined ? [] : Object.keys(next.post.variants).filter((ch) => next.post.channels.includes(ch));
      if (own.length > 0) next.warnings.push(`${own.join(", ")} still uses its own text, set under "variants" in the post file`);
      return next;
    });
  }

  /** Take a post off the schedule. The file is kept under posts/_cancelled. */
  async cancel(id: string): Promise<ManagedPost> {
    return this.locked(() => {
      const { ledger, views } = this.snapshot();
      const view = views.find((v) => v.post.id === id);
      if (!view) throw this.missing(id);
      this.assertNotSent(view, "cancelled");
      let target = this.cancelledFile(id);
      if (existsSync(target)) target = target.replace(/\.md$/, `.${this.clock().getTime()}.md`);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(view.post.file, target);
      const settled = view.deliveries.filter((d) => d.entry);
      if (settled.length > 0) {
        // Otherwise doctor and the attention list would keep reporting a post nobody can fix.
        for (const d of settled) {
          const reason = d.entry!.status === "failed" ? `cancelled after failing: ${d.entry!.error ?? "unknown error"}` : "cancelled";
          ledger.set(id, d.channel, { status: "skipped", error: reason }, this.clock());
        }
        ledger.save();
      }
      return view;
    });
  }

  /** Posts that failed, are stuck or won't go out as planned. */
  attention(): AttentionItem[] {
    return attention(this.cfg, loadPosts(this.cfg), new Ledger(this.cfg.stateDir), this.clock());
  }

  zoned(date: Date): string {
    return toZonedIso(date, this.cfg.timezone);
  }

  private snapshot(): Snapshot {
    const posts = loadPosts(this.cfg);
    const ledger = new Ledger(this.cfg.stateDir);
    const now = this.clock();
    const findings = lint(this.cfg, posts);
    const views = posts.map((post): ManagedPost => {
      const mine = findings.filter((f) => f.post === post);
      const errors = mine.filter((f) => f.severity === "error").map((f) => f.message);
      return {
        post,
        errors,
        warnings: mine.filter((f) => f.severity === "warn").map((f) => f.message),
        deliveries: post.channels.map((channel): Delivery => {
          const entry = safeEntry(ledger, post.id, channel);
          return {
            channel,
            platform: this.cfg.channels[channel]?.type,
            status: statusOf(this.cfg, post, entry, errors.length > 0, now),
            text: textFor(post, channel),
            ...(entry ? { entry } : {}),
          };
        }),
      };
    });
    return { posts, ledger, views };
  }

  private async locked<T>(fn: () => T): Promise<T> {
    try {
      return await withStateLock(this.cfg.stateDir, async () => fn(), { waitMs: this.lockWaitMs });
    } catch (error) {
      if (error instanceof LockedError) {
        throw error.busy
          ? new ManageError("busy", "Postline is publishing right now, so nothing was changed. Try again in a minute.")
          : new ManageError("locked", "This project's publish lock is held by another machine or was left behind, so nothing was changed. Trying again won't help: if nothing is publishing, someone must delete publish.lock from the project's state folder (.postline by default) on the server.");
      }
      throw error;
    }
  }

  private missing(id: string): ManageError {
    return existsSync(this.cancelledFile(id))
      ? new ManageError("cancelled", `Post ${id} has been cancelled.`, { post: id })
      : new ManageError("not_found", `There is no post ${id}.`);
  }

  /** `id` may come straight from a caller, so it only ever names a file directly in the folder. */
  private cancelledFile(id: string): string {
    return join(this.cfg.postsDir, CANCELLED_DIR, `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.md`);
  }

  private assertFuture(when: Date): void {
    const now = this.clock();
    if (when.getTime() <= now.getTime()) {
      throw new ManageError("in_past", `${this.zoned(when)} is not in the future; it is now ${this.zoned(now)}. Pick a later time.`, { now: utc(now) });
    }
  }

  private assertSlotFree(posts: Post[], channels: string[], when: Date): void {
    // A draft is only a plan: `postline plan` fills every empty slot with one.
    const other = postsInSlot(posts, channels, when).find((p) => p.status === "ready");
    if (!other) return;
    const channel = other.channels.find((ch) => channels.includes(ch))!;
    throw new ManageError("slot_taken", `Slot taken: ${channel} already has post ${other.id} at ${this.zoned(when)}. Pick another time, update that post, or pass force=true to post both.`, { post: other.id });
  }

  private assertNotSent(view: ManagedPost, verb: string): void {
    const id = view.post.id;
    const sent = view.deliveries.find((d) => d.status === "published");
    if (sent) {
      throw new ManageError("already_sent", `Post ${id} was already published on ${sent.channel}${sent.entry?.url ? ` (${sent.entry.url})` : ""}, so it can't be ${verb} here. Published posts are never edited or deleted by Postline.`, { post: id });
    }
    const unclear = view.deliveries.find((d) => d.status === "needs_review");
    if (unclear) {
      throw new ManageError(
        "needs_review",
        `Post ${id} may already have gone out on ${unclear.channel}: ${unclear.entry?.error ?? "a send started and its result was never recorded"}. It can't be ${verb} until someone checks the account and runs "postline mark" or "postline retry".`,
        { post: id },
      );
    }
  }

  private assertSendable(posts: Post[], candidate: Post): void {
    const problems = lint(this.cfg, posts)
      .filter((f) => f.post === candidate && f.severity === "error")
      .map((f) => f.message.replace(/ \(add variants\.[^)]*\)$/, ""));
    const size = candidate.image && existsSync(candidate.image) ? statSync(candidate.image).size : 0;
    for (const channel of candidate.channels) {
      if (size > MAX_BLOB && this.cfg.channels[channel]?.type === "bluesky") {
        problems.push(`${channel}: the image is ${Math.ceil(size / 1000)} KB and Bluesky allows ${MAX_BLOB / 1000} KB`);
      }
    }
    if (problems.length > 0) throw new ManageError("rejected", `Postline's rules reject this post, so nothing was saved: ${problems.join("; ")}.`, { problems });
  }

  /** Copy the image next to the post, inside the project, where lint and the publisher expect it. */
  private placeImage(postFile: string, image: PostImage): { path: string; undo: () => void } {
    const file = join(this.cfg.postsDir, MCP_DIR, "_media", `${image.id}.${image.mime === "image/png" ? "png" : "jpg"}`);
    const existed = existsSync(file);
    if (!existed) writeAtomic(file, image.bytes);
    return {
      path: relative(dirname(postFile), file).replaceAll("\\", "/"),
      undo: () => {
        if (!existed) rmSync(file, { force: true });
      },
    };
  }

  private byIdempotencyKey(channel: string, key: string): { id: string; cancelled: boolean } | undefined {
    for (const [dir, cancelled] of [[MCP_DIR, false], [CANCELLED_DIR, true]] as const) {
      const folder = join(this.cfg.postsDir, dir);
      if (!existsSync(folder)) continue;
      for (const name of readdirSync(folder)) {
        if (name.startsWith(".") || !name.endsWith(".md")) continue;
        const file = join(folder, name);
        const source = readFileSync(file, "utf8");
        let data: unknown;
        try {
          ({ data } = splitFrontMatter(source));
        } catch {
          continue; // lint reports files with broken front matter
        }
        if (typeof data !== "object" || data === null || (data as Record<string, unknown>).idempotencyKey !== key) continue;
        const post = parsePost(source, file, this.cfg);
        if (post.channels.includes(channel)) return { id: post.id, cancelled };
      }
    }
    return undefined;
  }
}

/** A post with an unsafe id can't have a ledger entry; lint reports the id itself. */
function safeEntry(ledger: Ledger, postId: string, channel: string): Entry | undefined {
  try {
    return ledger.get(postId, channel);
  } catch {
    return undefined;
  }
}
