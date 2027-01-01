import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectOk, fetchWithTimeout, PublishError, requireEnv, type AdapterDeps } from "./adapters/types.js";
import type { XChannelConfig } from "./config.js";
import { LockedError, withStateLock } from "./lock.js";

export const X_API = "https://api.x.com/2";

/** Refresh this long before the access token runs out (they last two hours). */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const LOCK_TRIES = 60;

interface SavedToken {
  version: 1;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

/**
 * X refresh tokens work once: each use returns a new one and kills the old one.
 * The environment variable is therefore only the first link of a chain, and
 * the current link is saved here. The folder is named after a hash of that
 * first token, so a new sign-in starts a new chain and projects that share a
 * token share its chain. It is outside the project, because that is a git repo.
 */
export function xTokenDir(env: NodeJS.ProcessEnv, firstRefreshToken: string): string {
  const base = env.POSTLINE_TOKENS_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "postline", "tokens");
  return join(base, `x-${createHash("sha256").update(firstRefreshToken).digest("hex").slice(0, 16)}`);
}

function readToken(dir: string): SavedToken | undefined {
  const file = join(dir, "token.json");
  if (!existsSync(file)) return undefined;
  let t: Partial<SavedToken> | null;
  try {
    t = JSON.parse(readFileSync(file, "utf8")) as Partial<SavedToken> | null;
  } catch {
    t = null;
  }
  if (t?.version !== 1 || typeof t.accessToken !== "string" || typeof t.refreshToken !== "string" || Number.isNaN(Date.parse(t.expiresAt ?? ""))) {
    throw new PublishError(`${file} is unreadable; delete it, sign in to X again and set the new refresh token`);
  }
  return t as SavedToken;
}

function saveToken(dir: string, token: SavedToken): void {
  const file = join(dir, "token.json");
  const fd = openSync(`${file}.tmp`, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(token, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(`${file}.tmp`, file);
}

/** Two processes using one refresh token would sign each other out, so wait for our turn. */
async function withTokenLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try {
      return await withStateLock(dir, fn);
    } catch (error) {
      if (!(error instanceof LockedError) || i >= LOCK_TRIES) throw error;
      await new Promise((done) => setTimeout(done, 500));
    }
  }
}

/** Environment variables the channel can't work without. */
export function xRequiredEnv(cfg: XChannelConfig): string[] {
  return cfg.refreshTokenEnv ? [cfg.refreshTokenEnv, cfg.clientIdEnv] : [cfg.tokenEnv];
}

/** A working access token: the one in tokenEnv as it is, or one kept fresh from refreshTokenEnv. */
export async function xAccessToken(name: string, cfg: XChannelConfig, deps: AdapterDeps): Promise<string> {
  if (!cfg.refreshTokenEnv) return requireEnv(deps.env, cfg.tokenEnv, name);

  const first = requireEnv(deps.env, cfg.refreshTokenEnv, name);
  const clientId = requireEnv(deps.env, cfg.clientIdEnv, name);
  // On a throwaway runner the new refresh token would be lost and the old one is dead.
  if (deps.env.GITHUB_ACTIONS === "true" && !deps.env.POSTLINE_TOKENS_DIR) {
    throw new PublishError(
      `${name}: refreshTokenEnv needs storage that survives between runs, which GitHub Actions runners don't have. ` +
        "Publish to X from a machine that stays up, or set POSTLINE_TOKENS_DIR to a persistent folder on a self-hosted runner",
    );
  }

  const dir = xTokenDir(deps.env, first);
  const fresh = (t: SavedToken): boolean => Date.parse(t.expiresAt) - Date.now() > REFRESH_MARGIN_MS;
  const saved = readToken(dir);
  if (saved && fresh(saved)) return saved.accessToken;

  return withTokenLock(dir, async () => {
    // Another process may have refreshed it while we waited.
    const current = readToken(dir);
    if (current && fresh(current)) return current.accessToken;
    const next = await refresh(name, cfg, deps, clientId, current?.refreshToken ?? first);
    saveToken(dir, next);
    return next.accessToken;
  });
}

async function refresh(name: string, cfg: XChannelConfig, deps: AdapterDeps, clientId: string, refreshToken: string): Promise<SavedToken> {
  const what = `${name}: sign-in refresh`;
  const secret = deps.env[cfg.clientSecretEnv];
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const form: Record<string, string> = { grant_type: "refresh_token", refresh_token: refreshToken };
  // Confidential apps prove themselves with the secret; public ones only name themselves.
  if (secret) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString("base64")}`;
  else form.client_id = clientId;

  let reply: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
  try {
    const res = await fetchWithTimeout(deps, `${X_API}/oauth2/token`, { method: "POST", headers, body: new URLSearchParams(form).toString() }, what);
    reply = (await (await expectOk(res, what)).json()) as typeof reply;
  } catch (error) {
    if (error instanceof PublishError && (error.status === 400 || error.status === 401)) {
      throw new PublishError(`${error.message}. If the sign-in has expired or was used elsewhere, sign in to X again and set ${cfg.refreshTokenEnv} to the new refresh token`, error.status, error.body);
    }
    throw error;
  }
  if (typeof reply.access_token !== "string" || typeof reply.refresh_token !== "string" || typeof reply.expires_in !== "number") {
    throw new PublishError(`${what}: X's reply had no new tokens; sign in to X again and set ${cfg.refreshTokenEnv}`);
  }
  return {
    version: 1,
    accessToken: reply.access_token,
    refreshToken: reply.refresh_token,
    expiresAt: new Date(Date.now() + reply.expires_in * 1000).toISOString(),
  };
}

/** X turned this access token down before its time: make the next attempt fetch a new one. */
export async function expireXToken(cfg: XChannelConfig, deps: AdapterDeps, accessToken: string): Promise<void> {
  const first = cfg.refreshTokenEnv ? deps.env[cfg.refreshTokenEnv] : undefined;
  if (!first) return;
  const dir = xTokenDir(deps.env, first);
  await withTokenLock(dir, async () => {
    const current = readToken(dir);
    if (current?.accessToken === accessToken) saveToken(dir, { ...current, expiresAt: new Date(0).toISOString() });
  });
}
