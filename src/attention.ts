import type { ChannelConfig, Config } from "./config.js";
import type { Post } from "./content.js";
import type { Entry, Ledger } from "./ledger.js";
import { lint } from "./lint.js";
import { publishRunning } from "./lock.js";

/**
 * uncertain: the send ended without a clear answer; the post may be live.
 * interrupted: a run died while sending; the post may be live.
 * failed: retries have stopped. Not posted, unless the summary says an earlier attempt had no clear answer.
 * retrying: not posted yet; the worker will try again.
 * blocked: lint errors keep it from being sent.
 * missed: it was too late when the worker saw it, so it was skipped.
 * overdue: its time has passed and no worker has picked it up.
 */
export type AttentionKind = "uncertain" | "interrupted" | "failed" | "retrying" | "blocked" | "missed" | "overdue";
export type AttentionAction = "check_channel" | "mark_published" | "mark_skipped" | "retry" | "edit" | "start_worker";

export interface AttentionItem {
  post: string;
  /** Empty when the post names no channel at all. */
  channel: string;
  platform: ChannelConfig["type"] | "unknown";
  kind: AttentionKind;
  /** False when the worker will sort it out without help. */
  needsAction: boolean;
  /** What happened, in one sentence. */
  summary: string;
  /** What the platform or postline reported. */
  error?: string;
  attempts: number;
  scheduledAt?: string;
  updatedAt?: string;
  nextAttemptAt?: string;
  actions: AttentionAction[];
}

/** The daemon checks every 15 minutes by default; two missed checks mean it isn't running. */
const OVERDUE_MS = 30 * 60 * 1000;

type State = Pick<AttentionItem, "kind" | "needsAction" | "summary" | "actions">;

const MAY_BE_LIVE: AttentionAction[] = ["check_channel", "mark_published", "retry"];

function fromEntry(cfg: Config, entry: Entry, when: Date | undefined, now: Date, running: boolean): State | undefined {
  const t = now.getTime();
  switch (entry.status) {
    case "published":
      return undefined;
    case "skipped":
      // "late" is the worker's own decision; anything else was marked by a person.
      if (entry.error !== "late") return undefined;
      return { kind: "missed", needsAction: true, summary: "Not posted: it was too far past its time when the worker saw it.", actions: ["retry", "mark_skipped"] };
    case "attempting":
      if (running) return undefined;
      return { kind: "interrupted", needsAction: true, summary: "May have been posted: a run stopped while sending it. It is held until someone checks the channel.", actions: MAY_BE_LIVE };
    case "uncertain":
      return { kind: "uncertain", needsAction: true, summary: "May have been posted: the send ended without a clear answer. It is held until someone checks the channel.", actions: MAY_BE_LIVE };
    case "failed": {
      const times = `${entry.attempts} attempt${entry.attempts === 1 ? "" : "s"}`;
      if (entry.retryBefore && t >= Date.parse(entry.retryBefore)) {
        return { kind: "uncertain", needsAction: true, summary: "May have been posted: an earlier send had no clear answer, and it is too late to retry safely.", actions: MAY_BE_LIVE };
      }
      if (entry.permanent || entry.attempts >= cfg.publish.maxAttempts) {
        if (entry.unclear) return { kind: "failed", needsAction: true, summary: `May have been posted: gave up after ${times}, and one of them had no clear answer.`, actions: MAY_BE_LIVE };
        return { kind: "failed", needsAction: true, summary: `Not posted: gave up after ${times}.`, actions: ["edit", "retry", "mark_skipped"] };
      }
      const next = Math.max(entry.nextAttemptAt ? Date.parse(entry.nextAttemptAt) : Date.parse(entry.updatedAt), when?.getTime() ?? 0);
      if (entry.attempts === 0) {
        if (!running && t - next > OVERDUE_MS) return { kind: "overdue", needsAction: true, summary: "Queued to be sent again, and no worker has picked it up. Is the daemon running?", actions: ["start_worker"] };
        return { kind: "retrying", needsAction: false, summary: "Queued to be sent again on the next run after its time.", actions: [] };
      }
      if (!running && t - next > OVERDUE_MS) {
        return { kind: "overdue", needsAction: true, summary: `Failed after ${times}, and no worker has picked up the retry. Is the daemon running?`, actions: ["start_worker"] };
      }
      return { kind: "retrying", needsAction: false, summary: `Not posted yet: ${times} failed, and the worker will try again.`, actions: [] };
    }
  }
}

/** Every post and channel that failed, is stuck, or won't go out as planned. Those needing a person come first. */
export function attention(cfg: Config, posts: Post[], ledger: Ledger, now: Date): AttentionItem[] {
  const items: AttentionItem[] = [];
  const running = publishRunning(cfg.stateDir);
  const byId = new Map(posts.map((post) => [post.id, post]));
  const problems = new Map<string, string[]>();
  for (const f of lint(cfg, posts)) {
    if (f.severity === "error") problems.set(f.post.id, [...(problems.get(f.post.id) ?? []), f.message]);
  }

  const add = (id: string, channel: string, state: State, entry?: Entry, error = entry?.error): void => {
    const when = byId.get(id)?.when;
    items.push({
      post: id,
      channel,
      platform: cfg.channels[channel]?.type ?? "unknown",
      ...state,
      ...(error === undefined || state.kind === "missed" ? {} : { error }),
      attempts: entry?.attempts ?? 0,
      ...(when ? { scheduledAt: when.toISOString() } : {}),
      ...(entry ? { updatedAt: entry.updatedAt } : {}),
      ...(entry?.nextAttemptAt ? { nextAttemptAt: entry.nextAttemptAt } : {}),
    });
  };
  const blocked: State = { kind: "blocked", needsAction: true, summary: "Will not be posted until its lint errors are fixed.", actions: ["edit"] };

  for (const [key, entry] of ledger.all()) {
    const [id, channel] = key.split("::") as [string, string];
    const state = fromEntry(cfg, entry, byId.get(id)?.when, now, running);
    if (!state) continue;
    const errors = problems.get(id);
    const current = byId.get(id);
    if ((state.kind === "retrying" || state.kind === "overdue") && (current?.status !== "ready" || !current.channels.includes(channel))) {
      // The post was removed, made a draft or taken off this channel, so the worker leaves it alone.
      if (entry.unclear) add(id, channel, { kind: "uncertain", needsAction: true, summary: "May have been posted: an earlier send had no clear answer, and the post has since been withdrawn here.", actions: ["check_channel", "mark_published", "mark_skipped"] }, entry);
      continue;
    }
    if (errors && (state.kind === "retrying" || state.kind === "overdue")) add(id, channel, blocked, entry, errors.join("; "));
    else add(id, channel, state, entry);
  }

  for (const post of byId.values()) {
    if (post.status !== "ready") continue;
    const errors = problems.get(post.id);
    if (errors && post.channels.length === 0) add(post.id, "", blocked, undefined, errors.join("; "));
    for (const channel of post.channels) {
      // A bad channel name or id is a lint error, and the ledger refuses to look it up.
      let known: Entry | undefined;
      try {
        known = ledger.get(post.id, channel);
      } catch {}
      if (known) continue;
      if (errors) add(post.id, channel, blocked, undefined, errors.join("; "));
      else if (!running && post.when && now.getTime() - post.when.getTime() > OVERDUE_MS) {
        add(post.id, channel, { kind: "overdue", needsAction: true, summary: "Its time has passed and no worker has picked it up. Is the daemon running?", actions: ["start_worker"] });
      }
    }
  }

  return items.sort((a, b) => Number(b.needsAction) - Number(a.needsAction) || (a.scheduledAt ?? "").localeCompare(b.scheduledAt ?? "") || a.post.localeCompare(b.post));
}

/** The same next steps as commands, for the terminal. */
export function commandsFor(item: AttentionItem): string[] {
  const target = `${item.post} ${item.channel}`;
  const steps: Record<AttentionAction, string> = {
    check_channel: `look for the post on ${item.channel} first`,
    mark_published: `it is there:      postline mark ${target} published --url URL`,
    mark_skipped: `drop it:          postline mark ${target} skipped`,
    retry: item.actions.includes("check_channel") ? `it is not there:  postline retry ${target}` : `send it again:    postline retry ${target}`,
    edit: "fix the post file",
    start_worker: "start the worker: postline daemon",
  };
  return item.actions.map((action) => steps[action]);
}
