import type { Config } from "./config.js";
import { loadPosts, type Post } from "./content.js";
import { Ledger, type Entry } from "./ledger.js";
import { Library } from "./library.js";
import { withStateLock } from "./lock.js";
import { sendAlerts, type Alert } from "./notify.js";
import { publishDue, type Outcome } from "./publish.js";
import { Renderer } from "./render/png.js";

// The commands that change what has been sent, without any printing, so the CLI
// and the MCP server run exactly the same steps.

/** How long a command waits for another one that holds the publish lock. */
export const LOCK_WAIT_MS = 10_000;

export interface PublishRun {
  now: Date;
  dryRun?: boolean;
  catchUp?: boolean;
  prepareOnly?: boolean;
  resumePrepared?: boolean;
  only?: string;
  /** Keep full-quality copies in the graphics library. Default: the config's setting. */
  library?: boolean;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  /** Runs before anything is sent, on the posts and ledger this run uses. Throws to refuse the run. */
  check?: (posts: Post[], ledger: Ledger) => void;
  log: (line: string) => void;
  warn: (line: string) => void;
}

/** One publish run: same lint gate, lateness rule, ledger steps and alerts every time. */
export async function runPublish(cfg: Config, run: PublishRun): Promise<Outcome[]> {
  // A dry run only reads the ledger, so it may run beside a daemon. Otherwise
  // wait briefly: editing tools hold the lock for an instant per change.
  return run.dryRun ? publishLocked(cfg, run) : withStateLock(cfg.stateDir, () => publishLocked(cfg, run), { waitMs: LOCK_WAIT_MS });
}

async function publishLocked(cfg: Config, run: PublishRun): Promise<Outcome[]> {
  // Read the posts and the ledger only once we hold the lock: a post edited a
  // moment ago can't go out from a stale copy, and the ledger reflects the last run.
  const posts = loadPosts(cfg);
  const ledger = new Ledger(cfg.stateDir);
  run.check?.(posts, ledger);
  const library = cfg.library.enabled && run.library !== false ? new Library(cfg) : undefined;
  const dryRun = Boolean(run.dryRun);
  let renderer: Renderer | undefined;
  try {
    const outcomes = await publishDue(cfg, posts, ledger, {
      now: run.now,
      dryRun,
      catchUp: Boolean(run.catchUp),
      prepareOnly: Boolean(run.prepareOnly),
      resumePrepared: Boolean(run.resumePrepared),
      ...(run.only === undefined ? {} : { only: run.only }),
      deps: { env: run.env, fetch: run.fetch, root: cfg.root, requestTimeoutMs: cfg.publish.requestTimeoutMs },
      renderer: () => (renderer ??= new Renderer(cfg, { ...(library ? { library } : {}), warn: run.warn })),
      ...(library ? { library } : {}),
      log: run.log,
    });
    if (!dryRun && !run.prepareOnly) {
      const alerts: Alert[] = [];
      for (const o of outcomes) {
        if (!isProblem(o)) continue;
        // Keyed on the problem, not the attempt, so a failure that repeats every
        // run (a card that won't render) is reported once a day.
        alerts.push({ event: o.result, message: `${o.post} -> ${o.channel}: ${o.detail ?? o.result}`, key: `${o.result}:${o.post}:${o.channel}:${o.detail ?? ""}` });
      }
      await sendAlerts(cfg, alerts, {
        env: run.env,
        fetch: run.fetch,
        root: cfg.root,
        requestTimeoutMs: cfg.publish.requestTimeoutMs,
        now: run.now,
        log: run.warn,
      });
    }
    return outcomes;
  } finally {
    await renderer?.close();
  }
}

export function isProblem(o: Outcome): o is Outcome & { result: "failed" | "uncertain" | "blocked" } {
  return o.result === "failed" || o.result === "uncertain" || o.result === "blocked";
}

/**
 * Let a post send again. Returns the entry as it was: undefined when there is
 * none, and a published one is left alone. `check` runs under the lock with that
 * entry, and throws to refuse.
 */
export async function retryDelivery(cfg: Config, id: string, channel: string, check?: (entry: Entry) => void): Promise<Entry | undefined> {
  return withStateLock(
    cfg.stateDir,
    async () => {
      const ledger = new Ledger(cfg.stateDir);
      const entry = ledger.get(id, channel);
      if (!entry) return undefined;
      check?.(entry);
      if (ledger.retry(id, channel) === "queued") ledger.save();
      return entry;
    },
    { waitMs: LOCK_WAIT_MS },
  );
}

/** Record an outcome by hand. `check` works as in retryDelivery. */
export async function markDelivery(
  cfg: Config,
  id: string,
  channel: string,
  status: "published" | "skipped",
  url?: string,
  check?: (entry: Entry | undefined) => void,
): Promise<Entry> {
  return withStateLock(
    cfg.stateDir,
    async () => {
      const ledger = new Ledger(cfg.stateDir);
      check?.(ledger.get(id, channel));
      const entry = ledger.set(id, channel, {
        status,
        ...(url === undefined ? {} : { url }),
        ...(status === "skipped" ? { error: "marked by hand" } : {}),
      });
      ledger.save();
      return entry;
    },
    { waitMs: LOCK_WAIT_MS },
  );
}
