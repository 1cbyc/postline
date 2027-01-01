import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isProblem, LOCK_WAIT_MS, markDelivery, retryDelivery, runPublish } from "../actions.js";
import { channelLimit } from "../adapters/index.js";
import { brief } from "../brief.js";
import { nextWeekStart, postsInSlot, slotFile, slotsBetween, weekOf, weekStart } from "../calendar.js";
import { loadConfig, type Config } from "../config.js";
import { displayPath, editPostSource, loadPosts, parsePost, splitFrontMatter, type Post } from "../content.js";
import { requiredEnv } from "../doctor.js";
import { Ledger, mayHaveGoneOut, type Entry, type EntryStatus } from "../ledger.js";
import { Library } from "../library.js";
import { lint, type Finding } from "../lint.js";
import { withStateLock } from "../lock.js";
import { assertSafeFileStem } from "../path.js";
import { duePairs } from "../publish.js";
import { Renderer } from "../render/png.js";
import { addDays, humanLabel, localDate, localTime, parseAt, toZonedIso } from "../time.js";

// The tools behind `postline mcp`. Each one is a thin layer over the module the
// matching CLI command uses, and reloads the project on every call, so edits
// made in an editor or by git are always seen. See ADR-014.

/** A refusal the caller can act on. The message is written to be shown as is. */
export class ToolError extends Error {}

export interface ToolContext {
  cwd: string;
  configFile?: string;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  now: () => Date;
}

export const LIST_STATUSES = ["draft", "ready", "queued", "attempting", "uncertain", "published", "failed", "skipped"] as const;
export type ListStatus = (typeof LIST_STATUSES)[number];

export interface RangeInput {
  from?: string | undefined;
  to?: string | undefined;
}

export interface ListInput extends RangeInput {
  status?: ListStatus | undefined;
  query?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface WriteInput {
  id?: string | undefined;
  at?: string | undefined;
  channels?: string[] | undefined;
  topic?: string | null | undefined;
  status?: "draft" | "ready" | undefined;
  card?: Record<string, unknown> | null | undefined;
  body?: string | undefined;
  variants?: Record<string, string> | null | undefined;
  force?: boolean | undefined;
}

type DeliveryState = EntryStatus | "draft" | "queued";

const MAX_RANGE_DAYS = 366;

/** Write through a dot-file so a daemon never reads half a post. */
function writeAtomic(file: string, data: string): void {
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

/** A post with an unsafe id can't have a ledger entry; lint reports the id itself. */
function entryFor(ledger: Ledger, postId: string, channel: string): Entry | undefined {
  try {
    return ledger.get(postId, channel);
  } catch {
    return undefined;
  }
}

export class ProjectTools {
  constructor(private readonly ctx: ToolContext) {}

  config(): Config {
    return loadConfig(this.ctx.cwd, this.ctx.configFile);
  }

  /**
   * Values that must never leave this process: tokens and passwords from the
   * environment, and webhook addresses, which are often secrets themselves.
   */
  secrets(): string[] {
    let cfg: Config;
    try {
      cfg = this.config();
    } catch {
      return [];
    }
    const { env } = this.ctx;
    const values: (string | undefined)[] = [];
    for (const ch of Object.values(cfg.channels)) {
      for (const name of requiredEnv(ch)) if (ch.type !== "bluesky" || name !== ch.identifierEnv) values.push(env[name]);
      if (ch.type === "webhook") values.push(env[ch.secretEnv], ch.url);
    }
    if (cfg.notify) values.push(cfg.notify.url, env[cfg.notify.urlEnv], env[cfg.notify.secretEnv]);
    // Anything shorter would blank out ordinary words.
    return values.filter((v): v is string => v !== undefined && v.length >= 4).sort((a, b) => b.length - a.length);
  }

  status(input: RangeInput = {}) {
    const cfg = this.config();
    const posts = loadPosts(cfg);
    const ledger = new Ledger(cfg.stateDir);
    const today = localDate(this.ctx.now(), cfg.timezone);
    const from = this.date(input.from, "from") ?? (input.to && input.to < today ? addDays(this.date(input.to, "to")!, -6) : today);
    const to = this.date(input.to, "to") ?? addDays(from, 6);
    this.checkRange(from, to);

    const inRange = posts.filter((p) => this.within(cfg, p, from, to));
    const slots = slotsBetween(cfg, from, to, posts);
    const slotTimes = new Set(slots.map((s) => s.at.getTime()));
    const rows = [
      ...slots.map((s) => ({ when: s.at, slot: true, posts: s.posts })),
      // Posts at a time the schedule doesn't list still go out, so show them too.
      ...inRange.filter((p) => !slotTimes.has(p.when!.getTime())).map((p) => ({ when: p.when!, slot: false, posts: [p] })),
    ].sort((a, b) => a.when.getTime() - b.when.getTime());

    return {
      project: cfg.brand.name,
      timezone: cfg.timezone,
      from,
      to,
      channels: Object.entries(cfg.channels).map(([name, ch]) => ({ name, type: ch.type, max_chars: channelLimit(ch).max })),
      empty_slots: slots.filter((s) => s.posts.length === 0).length,
      calendar: rows.map((row) => ({
        at: toZonedIso(row.when, cfg.timezone),
        label: humanLabel(row.when, cfg.timezone),
        ...(row.slot ? {} : { outside_schedule: true }),
        posts: row.posts.map((p) => this.summary(cfg, ledger, p)),
      })),
    };
  }

  brief(input: { week?: string | undefined } = {}): string {
    const cfg = this.config();
    const week = this.date(input.week, "week");
    return brief(cfg, loadPosts(cfg), week ? weekStart(cfg, week) : nextWeekStart(cfg, this.ctx.now()));
  }

  listPosts(input: ListInput = {}) {
    const cfg = this.config();
    const ledger = new Ledger(cfg.stateDir);
    const from = this.date(input.from, "from");
    const to = this.date(input.to, "to");
    if (from && to && from > to) throw new ToolError(`from (${from}) is after to (${to}).`);
    const query = input.query?.trim().toLowerCase();
    const limit = input.limit ?? 20;
    const offset = input.offset ?? 0;

    const found = loadPosts(cfg)
      .filter((p) => (!from && !to) || this.within(cfg, p, from, to))
      .filter((p) => {
        if (!input.status) return true;
        if (input.status === "draft" || input.status === "ready") return p.status === input.status;
        return p.channels.some((ch) => this.state(ledger, p, ch) === input.status);
      })
      .filter((p) => !query || `${p.id}\n${readFileSync(p.file, "utf8")}`.toLowerCase().includes(query))
      // Posts without a time are ideas; they come last.
      .sort((a, b) => (a.when?.getTime() ?? Infinity) - (b.when?.getTime() ?? Infinity) || a.id.localeCompare(b.id));
    const page = found.slice(offset, offset + limit);
    return {
      total: found.length,
      ...(offset + page.length < found.length ? { next_offset: offset + page.length } : {}),
      posts: page.map((p) => this.full(cfg, ledger, p)),
    };
  }

  getPost(id: string) {
    const cfg = this.config();
    const posts = loadPosts(cfg);
    const post = this.find(cfg, posts, id);
    return { ...this.full(cfg, new Ledger(cfg.stateDir), post), lint: this.findings(cfg, lint(cfg, posts).filter((f) => f.post.file === post.file)) };
  }

  async writePost(input: WriteInput) {
    const cfg = this.config();
    return withStateLock(cfg.stateDir, async () => this.writeLocked(cfg, input), { waitMs: LOCK_WAIT_MS });
  }

  private writeLocked(cfg: Config, input: WriteInput) {
    const posts = loadPosts(cfg);
    const ledger = new Ledger(cfg.stateDir);
    const existing = input.id !== undefined && posts.some((p) => p.id === input.id) ? this.find(cfg, posts, input.id) : undefined;
    const notes: string[] = [];

    if (existing) {
      this.assertEditable(ledger, existing);
    } else {
      if (input.id !== undefined) {
        try {
          assertSafeFileStem(input.id, "id");
        } catch (error) {
          throw new ToolError(`${(error as Error).message}.`);
        }
        if (this.usedInLedger(ledger, input.id)) {
          throw new ToolError(`The ledger already has an entry for "${input.id}", although its file is gone. Choose another id, or the new post would be treated as already sent.`);
        }
      }
      if (input.at === undefined || !input.body?.trim()) {
        throw new ToolError(`${input.id === undefined ? "A new post" : `There is no post "${input.id}" yet, and a new post`} needs both at and body.`);
      }
    }

    const channels = input.channels ?? existing?.channels ?? Object.keys(cfg.channels);
    const unknown = channels.filter((ch) => !Object.hasOwn(cfg.channels, ch));
    if (input.channels && (unknown.length > 0 || channels.length === 0 || new Set(channels).size !== channels.length)) {
      throw new ToolError(
        `${unknown.length > 0 ? `Unknown channel ${unknown.join(", ")}.` : "channels needs at least one channel, each listed once."} This project has: ${Object.keys(cfg.channels).join(", ")}.`,
      );
    }

    const when = input.at === undefined ? existing?.when : this.time(cfg, input.at);
    const moved = when?.getTime() !== existing?.when?.getTime();
    const added = channels.filter((ch) => !existing?.channels.includes(ch));

    const front: Record<string, unknown> = {};
    if (when && moved) front.at = this.atValue(cfg, when);

    // Only a new time or a new channel can take someone else's slot.
    if (when && (moved || added.length > 0)) {
      const others = posts.filter((p) => p !== existing);
      const holder = postsInSlot(others, moved ? channels : added, when)[0];
      if (holder && !input.force) {
        const shared = holder.channels.filter((ch) => channels.includes(ch)).join(", ");
        throw new ToolError(
          `Slot taken: ${shared} already has ${holder.status === "draft" ? "the draft" : "the post"} "${holder.id}" at ${humanLabel(when, cfg.timezone)} (${cfg.timezone}). ` +
            `Nothing was saved. Edit that post by passing id="${holder.id}", choose another time, or pass force=true if the user wants both.`,
        );
      }
      if (holder) front.sharedSlot = true;
      else if (existing?.sharedSlot && moved) front.sharedSlot = null;
    }

    const status = input.status ?? (existing ? undefined : "draft");
    if (status) front.status = status;
    if (input.channels || !existing) front.channels = channels;
    if (input.topic !== undefined) front.topic = input.topic;
    if (input.card !== undefined) front.card = input.card;
    if (input.variants !== undefined) front.variants = input.variants && Object.keys(input.variants).length > 0 ? input.variants : null;

    const file = existing?.file ?? this.newFile(cfg, posts, ledger, when!, input.id);
    let source: string;
    try {
      source = editPostSource(existing ? readFileSync(existing.file, "utf8") : "", {
        front,
        ...(input.body === undefined ? {} : { body: input.body.replace(/\r\n?/g, "\n") }),
      });
    } catch (error) {
      throw new ToolError(`${displayPath(cfg, file)} can't be edited safely: ${(error as Error).message}. Fix the file by hand first.`);
    }
    writeAtomic(file, source);

    const post = parsePost(source, file, cfg);
    const all = [...posts.filter((p) => p !== existing), post];
    const findings = this.findings(cfg, lint(cfg, all).filter((f) => f.post === post));
    const now = this.ctx.now();
    if (post.status === "draft") notes.push("This is a draft, so it will not be published. Set status=ready once the user approves it.");
    else if (findings.some((f) => f.severity === "error")) notes.push("This post has lint errors and will not be published until they are fixed.");
    else if (post.when && post.when.getTime() <= now.getTime()) {
      notes.push(`Its time has already passed: the next publish run sends it, or skips it when it is more than ${cfg.publish.lateMinutes} minutes late.`);
    }
    if (input.body !== undefined && input.variants === undefined) {
      const own = Object.keys(post.variants).filter((ch) => post.channels.includes(ch));
      if (own.length > 0) notes.push(`${own.join(", ")} still uses its own text from variants, which this change did not touch.`);
    }
    const settled = post.channels.filter((ch) => ["failed", "skipped"].includes(entryFor(ledger, post.id, ch)?.status ?? ""));
    if (settled.length > 0) notes.push(`The ledger still has an earlier result for ${settled.join(", ")}. Use retry to send it again there.`);
    return { created: !existing, post: this.full(cfg, ledger, post), lint: findings, notes };
  }

  lint(input: { ids?: string[] | undefined } = {}) {
    const cfg = this.config();
    const posts = loadPosts(cfg);
    const chosen = this.select(cfg, posts, input.ids);
    // Always lint the whole project: collisions and topic cooldowns need every post.
    const findings = this.findings(cfg, lint(cfg, posts).filter((f) => chosen.has(f.post)));
    const errors = findings.filter((f) => f.severity === "error").length;
    return { posts: chosen.size, errors, warnings: findings.length - errors, findings };
  }

  async render(input: { ids?: string[] | undefined } = {}) {
    const cfg = this.config();
    const posts = loadPosts(cfg);
    const chosen = [...this.select(cfg, posts, input.ids)];
    const cards: { id: string; file: string; width: number; height: number; cached: boolean; library_file?: string }[] = [];
    const errors: { id: string; message: string }[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const warnings: string[] = [];
    const library = cfg.library.enabled ? new Library(cfg) : undefined;
    const renderer = new Renderer(cfg, { ...(library ? { library } : {}), warn: (m) => warnings.push(m) });
    try {
      for (const post of chosen) {
        if (!post.card) {
          if (input.ids) skipped.push({ id: post.id, reason: post.image ? `uses its own image, ${displayPath(cfg, post.image)}` : "has no card" });
          continue;
        }
        // As in `postline render`: a draft's card is often a placeholder.
        if (!input.ids && post.status === "draft") {
          skipped.push({ id: post.id, reason: "draft; pass its id to render it" });
          continue;
        }
        try {
          const out = await renderer.render(post);
          cards.push({ id: post.id, file: out.file, width: out.width, height: out.height, cached: out.cached, ...(out.libraryFile ? { library_file: out.libraryFile } : {}) });
        } catch (error) {
          errors.push({ id: post.id, message: (error as Error).message });
        }
      }
    } finally {
      await renderer.close();
    }
    return { cards, skipped, errors, warnings };
  }

  async publish(input: { dry_run?: boolean | undefined; id?: string | undefined } = {}) {
    const cfg = this.config();
    const posts = loadPosts(cfg);
    const dryRun = input.dry_run !== false;
    const now = this.ctx.now();
    if (input.id !== undefined) this.find(cfg, posts, input.id);

    // An app that starts this server often has none of the user's shell
    // variables. Say so, instead of using up every due post's attempts.
    const pending = duePairs(cfg, posts, new Ledger(cfg.stateDir), now, input.id);
    const missing = new Set<string>();
    for (const { channel } of pending) {
      const ch = cfg.channels[channel];
      for (const name of ch ? requiredEnv(ch) : []) if (!this.ctx.env[name]) missing.add(name);
    }
    const missingText = [...missing].join(", ");
    if (!dryRun && missing.size > 0) {
      throw new ToolError(`Nothing was sent: ${missingText} not set for this server. Ask the user to add it to the MCP server's environment (see docs/guides/mcp.md). Never ask for the value in the conversation.`);
    }

    const log: string[] = [];
    const outcomes = await runPublish(cfg, {
      now,
      dryRun,
      ...(input.id === undefined ? {} : { only: input.id }),
      env: this.ctx.env,
      fetch: this.ctx.fetch,
      log: (line) => log.push(line),
      warn: (line) => log.push(line),
    });
    const ledger = new Ledger(cfg.stateDir);
    const notes: string[] = [];
    if (outcomes.length === 0) notes.push(`Nothing is due at ${toZonedIso(now, cfg.timezone)}. Posts are sent only once their time has come.`);
    if (dryRun && missing.size > 0) notes.push(`A real run would be refused: ${missingText} not set for this server.`);
    if (!dryRun && outcomes.length > 0) notes.push(`Commit and push ${displayPath(cfg, ledger.file)}, so no other scheduler sends these again.`);
    return {
      dry_run: dryRun,
      problems: outcomes.filter(isProblem).length,
      outcomes,
      ...(dryRun
        ? {}
        : { ledger: outcomes.map((o) => ({ post: o.post, channel: o.channel, ...ledger.get(o.post, o.channel) })) }),
      log,
      notes,
    };
  }

  async retry(input: { id: string; channel?: string | undefined; confirmed_not_live?: boolean | undefined }) {
    const cfg = this.config();
    const post = this.find(cfg, loadPosts(cfg), input.id);
    const ledger = new Ledger(cfg.stateDir);
    const channel = this.channel(
      post,
      ledger,
      input.channel,
      (entry) => entry !== undefined && entry.status !== "published",
      `"${post.id}" has nothing to retry: ${post.channels.map((ch) => `${ch} is ${this.state(ledger, post, ch)}`).join(", ")}.`,
    );
    const cleared = await retryDelivery(cfg, post.id, channel, (entry) => {
      if (entry.status === "published") {
        throw new ToolError(`"${post.id}" was already published on ${channel}${entry.url ? ` (${entry.url})` : ""}. Retrying would post it twice, so nothing was changed.`);
      }
      if (mayHaveGoneOut(entry) && !input.confirmed_not_live) {
        throw new ToolError(
          `"${post.id}" may already be live on ${channel} (${entry.status}${entry.error ? `: ${entry.error}` : ""}). Ask the user to look at the account. ` +
            `If it is live, use mark with state=published. If it is not, call retry again with confirmed_not_live=true.`,
        );
      }
    });
    if (!cleared) throw new ToolError(`There is no ledger entry for "${post.id}" on ${channel}, so there is nothing to retry.`);

    const notes = ["The entry is cleared. Nothing was sent: the post goes out on the next publish run after its time."];
    return { post: post.id, channel, cleared, notes };
  }

  async mark(input: { id: string; state: "published" | "skipped"; channel?: string | undefined; url?: string | undefined }) {
    const cfg = this.config();
    const post = this.find(cfg, loadPosts(cfg), input.id);
    const ledger = new Ledger(cfg.stateDir);
    const channel = this.channel(post, ledger, input.channel, (entry) => entry?.status !== "published" && mayHaveGoneOut(entry), `"${post.id}" goes to ${post.channels.join(", ")}. Say which one with channel.`);
    const entry = await markDelivery(cfg, post.id, channel, input.state, input.url, (current) => {
      if (current?.status === "published" && input.state === "skipped") {
        throw new ToolError(`The ledger shows "${post.id}" as published on ${channel}${current.url ? ` (${current.url})` : ""}, so it can't be marked skipped.`);
      }
    });
    return { post: post.id, channel, entry };
  }

  // --- shared pieces ---

  private find(cfg: Config, posts: Post[], id: string): Post {
    const found = posts.filter((p) => p.id === id);
    if (found.length > 1) throw new ToolError(`${found.length} files use the id "${id}": ${found.map((p) => displayPath(cfg, p.file)).join(", ")}. Give each its own id first.`);
    if (!found[0]) throw new ToolError(`There is no post "${id}". Use list_posts or status to find ids.`);
    return found[0];
  }

  private select(cfg: Config, posts: Post[], ids: string[] | undefined): Set<Post> {
    if (!ids) return new Set(posts);
    const missing = ids.filter((id) => !posts.some((p) => p.id === id));
    if (missing.length > 0) throw new ToolError(`There is no post ${missing.map((id) => `"${id}"`).join(", ")}. Use list_posts or status to find ids.`);
    return new Set(posts.filter((p) => ids.includes(p.id)));
  }

  /** The channel to act on: the one named, the only one, or the only one that `wants`. */
  private channel(post: Post, ledger: Ledger, named: string | undefined, wants: (entry: Entry | undefined) => boolean, otherwise: string): string {
    if (named !== undefined) {
      if (post.channels.includes(named) || entryFor(ledger, post.id, named)) return named;
      throw new ToolError(`"${post.id}" does not go to "${named}". Its channels are ${post.channels.join(", ")}.`);
    }
    if (post.channels.length === 1) return post.channels[0]!;
    const matches = post.channels.filter((ch) => wants(entryFor(ledger, post.id, ch)));
    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0) throw new ToolError(otherwise);
    throw new ToolError(`Say which channel: ${matches.map((ch) => `${ch} (${this.state(ledger, post, ch)})`).join(", ")}.`);
  }

  private assertEditable(ledger: Ledger, post: Post): void {
    // Every entry for this id, not only the channels the file lists today.
    for (const [key, entry] of ledger.all()) {
      const [id, channel] = key.split("::") as [string, string];
      if (id !== post.id) continue;
      if (entry.status === "published") {
        throw new ToolError(`"${post.id}" was already published on ${channel}${entry.url ? ` (${entry.url})` : ""}, so it can't be edited. Write a new post instead.`);
      }
      if (mayHaveGoneOut(entry)) {
        throw new ToolError(`"${post.id}" may already be live on ${channel} (${entry.status}), so it can't be edited yet. Ask the user to check the account, then use mark or retry.`);
      }
    }
  }

  private usedInLedger(ledger: Ledger, id: string): boolean {
    return ledger.all().some(([key]) => key.startsWith(`${id}::`));
  }

  /** Follows the project's own layout: flat when its posts are, otherwise the weekly folders `postline plan` makes. */
  private newFile(cfg: Config, posts: Post[], ledger: Ledger, when: Date, id: string | undefined): string {
    const date = localDate(when, cfg.timezone);
    const planned = slotFile(cfg, weekOf(cfg, date), date, localTime(when, cfg.timezone));
    const dir = posts.length > 0 && posts.every((p) => dirname(p.file) === cfg.postsDir) ? cfg.postsDir : dirname(planned);
    const stem = id ?? basename(planned, ".md");
    for (let n = 1; ; n++) {
      const name = n === 1 ? stem : `${stem}-${n}`;
      const file = join(dir, `${name}.md`);
      const free = !existsSync(file) && !posts.some((p) => p.id === name) && !this.usedInLedger(ledger, name);
      if (free) return file;
      if (id !== undefined) throw new ToolError(`${displayPath(cfg, file)} already exists with a different id. Choose another id.`);
    }
  }

  private time(cfg: Config, value: string): Date {
    let when: Date;
    try {
      when = parseAt(value, cfg.timezone);
    } catch (error) {
      throw new ToolError(`${(error as Error).message}. Use local time in ${cfg.timezone}, such as "2026-10-27 09:00", or ISO 8601 with an offset.`);
    }
    return new Date(Math.floor(when.getTime() / 60_000) * 60_000);
  }

  /** Local time, as people write it, unless a clock change makes that ambiguous. */
  private atValue(cfg: Config, when: Date): string {
    const local = `${localDate(when, cfg.timezone)} ${localTime(when, cfg.timezone)}`;
    return parseAt(local, cfg.timezone).getTime() === when.getTime() ? local : toZonedIso(when, cfg.timezone);
  }

  private date(value: string | undefined, label: string): string | undefined {
    if (value === undefined) return undefined;
    try {
      return addDays(value, 0);
    } catch {
      throw new ToolError(`${label} "${value}" is not a date. Use YYYY-MM-DD.`);
    }
  }

  private checkRange(from: string, to: string): void {
    if (from > to) throw new ToolError(`from (${from}) is after to (${to}).`);
    if (addDays(from, MAX_RANGE_DAYS) < to) throw new ToolError(`That range is longer than ${MAX_RANGE_DAYS} days. Ask for a shorter one.`);
  }

  private within(cfg: Config, post: Post, from: string | undefined, to: string | undefined): boolean {
    if (!post.when) return false;
    const date = localDate(post.when, cfg.timezone);
    return (!from || date >= from) && (!to || date <= to);
  }

  private state(ledger: Ledger, post: Post, channel: string): DeliveryState {
    return entryFor(ledger, post.id, channel)?.status ?? (post.status === "draft" ? "draft" : "queued");
  }

  private summary(cfg: Config, ledger: Ledger, post: Post) {
    return {
      id: post.id,
      file: displayPath(cfg, post.file),
      ...(post.when ? { at: toZonedIso(post.when, cfg.timezone) } : {}),
      status: post.status,
      channels: post.channels,
      ...(post.topic === undefined ? {} : { topic: post.topic }),
      ledger: Object.fromEntries(
        post.channels.map((ch) => {
          const entry = entryFor(ledger, post.id, ch);
          return [ch, entry ?? { status: this.state(ledger, post, ch) }];
        }),
      ),
    };
  }

  private full(cfg: Config, ledger: Ledger, post: Post) {
    let frontMatter: unknown;
    try {
      frontMatter = splitFrontMatter(readFileSync(post.file, "utf8")).data;
    } catch {
      frontMatter = null; // lint explains what is wrong with the YAML
    }
    return { ...this.summary(cfg, ledger, post), front_matter: frontMatter, body: post.body };
  }

  private findings(cfg: Config, findings: Finding[]) {
    return findings.map((f) => ({ id: f.post.id, file: displayPath(cfg, f.post.file), severity: f.severity, rule: f.rule, message: f.message }));
  }
}
