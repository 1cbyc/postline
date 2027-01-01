import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export class LockedError extends Error {
  constructor(
    message: string,
    /** Another process is working and will let go; otherwise someone has to remove the lock. */
    readonly busy = false,
  ) {
    super(message);
  }
}

interface Holder {
  pid: number;
  host: string;
  since: string;
}

function readHolder(file: string): Holder | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null) return undefined;
    const { pid, host, since } = value as Record<string, unknown>;
    if (typeof pid !== "number" || typeof host !== "string" || typeof since !== "string") return undefined;
    return { pid, host, since };
  } catch {
    return undefined;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Hold an exclusive lock on the project's state directory while `fn` runs, so
 * two postline processes never read and write the ledger at the same time.
 * A lock left behind by a process that died on this machine is taken over;
 * one held from another machine (e.g. a shared folder) has to be removed by hand.
 * With `waitMs`, a busy lock is retried for that long before giving up.
 */
export async function withStateLock<T>(stateDir: string, fn: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? 0);
  for (;;) {
    let started = false;
    try {
      return await holdStateLock(stateDir, () => {
        started = true;
        return fn();
      });
    } catch (error) {
      // Only wait for the lock itself; never run fn twice.
      if (started || !(error instanceof LockedError && error.busy) || Date.now() >= deadline) throw error;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}

async function holdStateLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, "publish.lock");
  const me: Holder = { pid: process.pid, host: hostname(), since: new Date().toISOString() };

  let fd: number | undefined;
  let released = 0;
  for (let tries = 0; fd === undefined; tries++) {
    try {
      fd = openSync(file, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || tries > 0) throw lockError(file, error);
      // The holder creates the file, then writes its details; give it a moment.
      let holder = readHolder(file);
      for (let wait = 0; !holder && wait < 10 && existsSync(file); wait++) {
        await new Promise((done) => setTimeout(done, 50));
        holder = readHolder(file);
      }
      if (holder && (holder.host !== me.host || isRunning(holder.pid))) {
        throw new LockedError(
          `another postline process (pid ${holder.pid} on ${holder.host}, since ${holder.since}) is using ${stateDir}; ` +
            `if it is no longer running, delete ${file}`,
          holder.host === me.host,
        );
      }
      // Released while we waited: try to take it again, a few times at most.
      if (!holder && !existsSync(file) && released < 3) {
        released++;
        tries = -1;
        continue;
      }
      if (!holder) throw new LockedError(`${file} exists but is unreadable; if no postline process is running, delete it`);
      rmSync(file, { force: true });
    }
  }
  try {
    writeSync(fd, JSON.stringify(me));
  } finally {
    closeSync(fd);
  }

  try {
    return await fn();
  } finally {
    if (readHolder(file)?.pid === me.pid) rmSync(file, { force: true });
  }
}

function lockError(file: string, error: unknown): Error {
  if ((error as NodeJS.ErrnoException).code === "EEXIST") return new LockedError(`another postline process just took ${file}`, true);
  return error instanceof Error ? error : new Error(String(error));
}

/** Is another live process on this machine publishing right now? Then an "attempting" entry is simply in progress. */
export function publishRunning(stateDir: string): boolean {
  const holder = readHolder(join(stateDir, "publish.lock"));
  return Boolean(holder && Number.isSafeInteger(holder.pid) && holder.pid > 0 && holder.pid !== process.pid && holder.host === hostname() && isRunning(holder.pid));
}
