import type { Post } from "../content.js";

export interface MediaInput {
  bytes: Buffer;
  mime: "image/png" | "image/jpeg";
  alt: string;
  width?: number;
  height?: number;
}

export interface PublishInput {
  post: Post;
  channel: string;
  text: string;
  image?: MediaInput;
  /** When this attempt started, on the publish run's clock. */
  attemptStartedAt?: Date;
  /** A deadline left by an earlier unclear send; past it, sending again could duplicate. */
  retryBefore?: Date;
  /** The publish run's clock, for checks made just before the post is sent. */
  now?: () => Date;
}

export interface PublishResult {
  id: string;
  url?: string;
  /** Sent, but something about the reply is worth logging. */
  warning?: string;
}

export interface Adapter {
  publish(input: PublishInput): Promise<PublishResult>;
}

export type FetchLike = typeof fetch;

export interface AdapterDeps {
  env: NodeJS.ProcessEnv;
  fetch: FetchLike;
  root: string;
  requestTimeoutMs?: number;
  /** Pause between checks on an uploaded image (tests shorten it). */
  pollMs?: number;
}

export async function fetchWithTimeout(
  deps: AdapterDeps,
  input: string | URL | Request,
  init: RequestInit | undefined,
  what: string,
): Promise<Response> {
  const timeoutMs = deps.requestTimeoutMs ?? 30_000;
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const callerSignal = init?.signal;
  const abortFromCaller = (): void => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  try {
    return await deps.fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new PublishError(`${what} timed out after ${timeoutMs} ms`);
    throw error;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

export class PublishError extends Error {
  /** The network's answer won't change by trying again (a rejected text, a missing permission). */
  permanent?: boolean;
  /** The network asked us not to try again before this time. */
  retryAt?: Date;
  /** The post may have gone out, but a retry is safe because the network deduplicates it. */
  unclear?: boolean;

  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
    /** Retrying is only safe before this time; after it, the send counts as uncertain. */
    readonly retryBefore?: Date,
  ) {
    super(message);
  }
}

/**
 * The request that creates the post may have reached the network, and we
 * cannot tell whether it went out. Never retried automatically.
 */
export class DeliveryUncertainError extends PublishError {}

/** 4xx means the network looked at the request and turned it down. 408 only says that it stopped waiting. */
export function definitelyRejected(error: unknown): boolean {
  return error instanceof PublishError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/**
 * Wrap the one request that makes a post public, plus reading its response.
 * Anything other than a clear rejection (timeouts, dropped connections, 5xx,
 * an unreadable 2xx) becomes a DeliveryUncertainError so it is not retried.
 */
export async function deliver<T>(what: string, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (definitelyRejected(error) || error instanceof DeliveryUncertainError) throw error;
    // PublishErrors already name the request; raw fetch/JSON errors don't.
    if (error instanceof PublishError) {
      throw new DeliveryUncertainError(`${error.message} (it may have gone out)`, error.status, error.body);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new DeliveryUncertainError(`${what}: ${message} (it may have gone out)`);
  }
}

export async function expectOk(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  let body = "";
  try {
    body = (await res.text()).slice(0, 2000);
  } catch {}
  const reason = reasonFrom(body);
  const error = new PublishError(`${what} failed: HTTP ${res.status}${reason ? ` ${reason}` : ""}`, res.status, body);
  const retryAt = retryTime(res.headers, res.status);
  if (retryAt) error.retryAt = retryAt;
  throw error;
}

/** The sentence a network wrote for people, out of its JSON error. Falls back to the raw body. */
function reasonFrom(body: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return body;
  }
  if (typeof value !== "object" || value === null) return body;
  const v = value as Record<string, unknown>;
  const parts: string[] = [];
  const add = (part: unknown): void => {
    if (typeof part === "string" && part.trim() && !parts.includes(part)) parts.push(part);
  };
  // LinkedIn and Bluesky: message. X: detail, plus errors[].message. Mastodon and OAuth: error, error_description.
  add(v.message);
  add(v.detail);
  if (Array.isArray(v.errors)) for (const e of v.errors) if (typeof e === "object" && e !== null) add((e as Record<string, unknown>).message);
  if (parts.length === 0) {
    add(v.error);
    add(v.error_description);
    add(v.title);
  }
  return parts.length ? parts.join("; ") : body;
}

/** A later time than this is a broken header, not a rate limit. */
const MAX_RETRY_WAIT_MS = 31 * 24 * 60 * 60 * 1000;

/** When a rate limited response says to come back. */
function retryTime(headers: Headers, status: number): Date | undefined {
  if (status !== 429 && status !== 503) return undefined;
  const now = Date.now();
  let at = Number.NaN;
  const after = headers.get("retry-after");
  if (after) at = /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
  else if (/^\d+$/.test(headers.get("x-rate-limit-reset") ?? "")) at = Number(headers.get("x-rate-limit-reset")) * 1000;
  if (!(at > now && at <= now + MAX_RETRY_WAIT_MS)) return undefined;
  return new Date(at);
}

const PERMANENT = new Set([400, 401, 402, 403, 404, 413, 422]);

/** Flag answers that only a person can change, so the worker reports them at once instead of retrying. */
export async function finalWhenRejected<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PublishError && !(error instanceof DeliveryUncertainError) && error.status !== undefined && PERMANENT.has(error.status)) {
      error.permanent = true;
    }
    throw error;
  }
}

export function requireEnv(env: NodeJS.ProcessEnv, name: string, channel: string): string {
  const v = env[name];
  if (!v) throw new PublishError(`${channel}: environment variable ${name} is not set`);
  return v;
}
