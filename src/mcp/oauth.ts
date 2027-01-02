import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AccessError, type AccessStore, type Principal } from "./access.js";

// OAuth 2.1 sign-in for apps that can't send an API key, such as ChatGPT and the
// Claude apps. A person proves who they are by entering their key once, on our own
// page; the app gets its own tokens and never sees the key. Revoking the key ends
// every sign-in made with it. Clients are public (PKCE, no secret).

const SCOPE = "posts";
const CODE_MS = 60_000;
const ACCESS_MS = 60 * 60_000;
const REFRESH_MS = 90 * 24 * 60 * 60_000;
/** Apps repeat a refresh when an answer is lost, or refresh twice at once. Reuse after this means a leak. */
const REUSE_GRACE_MS = 60_000;
const CLIENT_CACHE_MS = 10 * 60_000;
const MAX_CACHED_CLIENTS = 100;
const MAX_CLIENT_DOC_BYTES = 64 * 1024;
const MAX_REDIRECTS = 10;
const GRANT_ID_LENGTH = 16;
const DCR_PREFIX = "dcr_";
const REFRESH_PREFIX = "plr_";

interface Client {
  name: string;
  redirectUris: string[];
}

interface Grant {
  id: string;
  keyId: string;
  clientId: string;
  clientName: string;
  createdAt: string;
  /** Hashes of live access tokens, with their expiry. */
  access: { hash: string; expiresAt: number }[];
  refresh: { hash: string; expiresAt: number; usedAt?: number }[];
}

interface Code {
  keyId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
  grantId?: string;
}

export interface OAuthOptions {
  /** The address people enter in their app, e.g. https://example.com/mcp. */
  publicUrl: string;
  file: string;
  access: AccessStore;
  clock: () => Date;
  fetchDocument: (url: string, maxBytes: number) => Promise<Buffer>;
  log: (line: string) => void;
}

export interface OAuthReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** An error the app is told about, in OAuth's own terms. */
class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Something wrong with the app itself. Shown to the person, never redirected. */
class ClientError extends Error {}

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const token = (prefix: string): string => prefix + randomBytes(32).toString("base64url");
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const escape = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isLoopback = (url: URL): boolean => url.protocol === "http:" && LOOPBACK.has(url.hostname);

/** https, this device, or an app's own scheme such as cursor:// or com.example.app:/. */
function redirectTarget(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 2_000 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.hash || url.username || url.password) return undefined;
  if (url.protocol === "https:" || isLoopback(url)) return url;
  const appScheme = /^[a-z][a-z0-9+.-]*:\//.test(value) && !["http:", "file:", "ftp:", "ws:", "wss:", "javascript:", "data:", "blob:", "vbscript:"].includes(url.protocol);
  return appScheme ? url : undefined;
}

/** Exact, except that an app listening on this device picks a free port each time (RFC 8252). */
function redirectAllowed(given: string, registered: string[]): boolean {
  if (registered.includes(given)) return true;
  const url = redirectTarget(given);
  if (!url || !isLoopback(url)) return false;
  return registered.some((value) => {
    const other = redirectTarget(value);
    return other !== undefined && isLoopback(other) && other.hostname === url.hostname && other.pathname === url.pathname && other.search === url.search;
  });
}

function readClient(data: unknown): Client {
  const { client_name: name, redirect_uris: uris } = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECTS || !uris.every((u) => redirectTarget(u))) {
    throw new ClientError("redirect_uris must list https addresses, loopback addresses or app links");
  }
  return { name: typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 80) : "An app", redirectUris: uris as string[] };
}

/** Repeated parameters are refused, so two readers can't see different values. */
function single(params: URLSearchParams): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of params) {
    if (out.has(key)) throw new ClientError(`${key} was sent more than once`);
    out.set(key, value);
  }
  return out;
}

function parseForm(contentType: string | undefined, body: string): URLSearchParams {
  if (contentType?.split(";", 1)[0]!.trim().toLowerCase() !== "application/x-www-form-urlencoded") throw new OAuthError("invalid_request", "send application/x-www-form-urlencoded");
  return new URLSearchParams(body);
}

class GrantStore {
  private readonly grants: Map<string, Grant>;

  constructor(private readonly file: string) {
    let list: Grant[] = [];
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; grants?: unknown };
      if (data?.version !== 1 || !Array.isArray(data.grants)) throw new AccessError(`${file} is not a valid postline sign-in file`);
      list = data.grants as Grant[];
    }
    this.grants = new Map(list.map((g) => [g.id, g]));
  }

  get(id: string): Grant | undefined {
    return this.grants.get(id);
  }

  find(test: (grant: Grant) => boolean): Grant | undefined {
    return [...this.grants.values()].find(test);
  }

  set(grant: Grant): void {
    this.grants.set(grant.id, grant);
  }

  delete(id: string): void {
    this.grants.delete(id);
  }

  save(now: number, keyIds: Set<string>): void {
    for (const g of this.grants.values()) {
      g.access = g.access.filter((a) => a.expiresAt > now);
      g.refresh = g.refresh.filter((r) => r.expiresAt > now && (r.usedAt === undefined || now - r.usedAt <= REUSE_GRACE_MS));
      if (g.refresh.length === 0 || !keyIds.has(g.keyId)) this.grants.delete(g.id);
    }
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, grants: [...this.grants.values()] }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

export class OAuthServer {
  private readonly resource: string;
  private readonly issuer: string;
  private readonly path: string;
  private readonly grants: GrantStore;
  private readonly codes = new Map<string, Code>();
  private readonly clients = new Map<string, { client: Client; until: number }>();

  constructor(private readonly options: OAuthOptions) {
    const url = new URL(URL.canParse(options.publicUrl) ? options.publicUrl : "about:blank");
    if (url.search || url.hash || url.username || url.password || url.pathname !== "/mcp" || (url.protocol !== "https:" && !isLoopback(url))) {
      throw new AccessError("the public URL must be an https:// address ending in /mcp, such as https://example.com/mcp");
    }
    this.resource = url.href;
    this.issuer = url.origin;
    this.path = url.pathname;
    this.grants = new GrantStore(options.file);
  }

  /** The WWW-Authenticate header that tells an app where to sign in. */
  challenge(sentToken: boolean): string {
    return `Bearer realm="postline", resource_metadata="${this.issuer}/.well-known/oauth-protected-resource${this.path}", scope="${SCOPE}"${sentToken ? ', error="invalid_token"' : ""}`;
  }

  authenticate(header: string | undefined): Principal | undefined {
    const given = /^Bearer +(\S+)$/i.exec(header ?? "")?.[1];
    if (!given) return undefined;
    const wanted = hash(given);
    const now = this.now();
    const grant = this.grants.find((g) => g.access.some((a) => a.expiresAt > now && same(a.hash, wanted)));
    return grant && this.options.access.principal(grant.keyId);
  }

  /** undefined when the path isn't ours. */
  async handle(method: string, path: string, query: string, contentType: string | undefined, body: () => Promise<string | undefined>): Promise<OAuthReply | undefined> {
    const route = `${method} ${path}`;
    if (route === `GET /.well-known/oauth-protected-resource${this.path}` || route === "GET /.well-known/oauth-protected-resource") {
      return json(200, { resource: this.resource, authorization_servers: [this.issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Postline" });
    }
    if (route === "GET /.well-known/oauth-authorization-server") return json(200, this.metadata());
    if (path === `${this.path}/authorize` && (method === "GET" || method === "POST")) {
      return this.authorize(method, query, contentType, body);
    }
    if (route !== `POST ${this.path}/token` && route !== `POST ${this.path}/register`) return undefined;
    try {
      const text = await body();
      if (text === undefined) throw new OAuthError("invalid_request", "request is too large");
      return path.endsWith("/token") ? this.exchange(single(parseForm(contentType, text))) : this.register(text);
    } catch (error) {
      if (error instanceof OAuthError) return json(400, { error: error.code, error_description: error.message });
      if (error instanceof ClientError) return json(400, { error: path.endsWith("/token") ? "invalid_request" : "invalid_client_metadata", error_description: error.message });
      throw error;
    }
  }

  private metadata() {
    const at = (name: string) => `${this.issuer}${this.path}/${name}`;
    return {
      issuer: this.issuer,
      authorization_endpoint: at("authorize"),
      token_endpoint: at("token"),
      registration_endpoint: at("register"),
      scopes_supported: [SCOPE],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** The id holds the registration itself, so strangers can't fill a store. */
  private register(text: string): OAuthReply {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ClientError("the body is not JSON");
    }
    const client = readClient(data);
    const id = DCR_PREFIX + Buffer.from(JSON.stringify([client.name, ...client.redirectUris])).toString("base64url");
    if (id.length > 4_000) throw new ClientError("the registration is too long");
    return json(201, {
      client_id: id,
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: SCOPE,
    });
  }

  private async client(id: string): Promise<Client> {
    if (id.startsWith(DCR_PREFIX)) {
      try {
        const [name, ...uris] = JSON.parse(Buffer.from(id.slice(DCR_PREFIX.length), "base64url").toString()) as unknown[];
        return readClient({ client_name: name, redirect_uris: uris });
      } catch {
        throw new ClientError("client_id is not one this server gave out");
      }
    }
    if (!/^https:\/\/[^/]+\/./.test(id)) throw new ClientError("client_id is unknown");
    const now = this.now();
    const cached = this.clients.get(id);
    if (cached && cached.until > now) return cached.client;
    let data: unknown;
    try {
      data = JSON.parse((await this.options.fetchDocument(id, MAX_CLIENT_DOC_BYTES)).toString("utf8"));
    } catch (error) {
      this.options.log(`oauth: client ${JSON.stringify(id.slice(0, 200))}: ${(error as Error).message}`);
      throw new ClientError("the app's details could not be read");
    }
    if ((data as { client_id?: unknown } | null)?.client_id !== id) throw new ClientError("the app's details are for a different client_id");
    const client = readClient(data);
    if (this.clients.size >= MAX_CACHED_CLIENTS) this.clients.clear();
    this.clients.set(id, { client, until: now + CLIENT_CACHE_MS });
    return client;
  }

  private async authorize(method: string, query: string, contentType: string | undefined, body: () => Promise<string | undefined>): Promise<OAuthReply> {
    let params: Map<string, string>;
    let client: Client;
    let redirectUri: string;
    try {
      const text = method === "POST" ? await body() : query;
      if (text === undefined) throw new ClientError("the request is too large");
      params = single(method === "POST" ? parseForm(contentType, text) : new URLSearchParams(text));
      client = await this.client(params.get("client_id") ?? "");
      redirectUri = params.get("redirect_uri") ?? "";
      if (!redirectAllowed(redirectUri, client.redirectUris)) throw new ClientError("redirect_uri is not one the app registered");
    } catch (error) {
      if (error instanceof ClientError || error instanceof OAuthError) return page(400, "Can't sign in", `<p>This sign-in link is not valid: ${escape(error.message)}.</p><p>Go back to your app and connect again.</p>`);
      throw error;
    }

    const back = (values: Record<string, string>): OAuthReply => {
      const url = new URL(redirectUri);
      for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
      const state = params.get("state");
      if (state !== undefined) url.searchParams.set("state", state);
      url.searchParams.set("iss", this.issuer);
      return { status: 303, headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }, body: "" };
    };
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("response_type") !== "code") return back({ error: "unsupported_response_type" });
    if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    if (!this.forUs(params.get("resource"))) return back({ error: "invalid_target", error_description: `resource must be ${this.resource}` });

    if (method === "GET") return this.form(params, client, redirectUri);
    if (params.get("action") === "cancel") return back({ error: "access_denied" });
    const principal = this.options.access.authenticate(`Bearer ${(params.get("key") ?? "").trim()}`);
    if (!principal) return this.form(params, client, redirectUri, "That key isn't valid. Check that you copied all of it.");

    const now = this.now();
    for (const [key, code] of this.codes) if (code.expiresAt <= now) this.codes.delete(key);
    const code = token("plc_");
    this.codes.set(hash(code), { keyId: principal.keyId, clientId: params.get("client_id")!, clientName: client.name, redirectUri, challenge, expiresAt: now + CODE_MS });
    return back({ code });
  }

  private form(params: Map<string, string>, client: Client, redirectUri: string, problem?: string): OAuthReply {
    const target = new URL(redirectUri);
    const where = isLoopback(target) ? "an app on this device" : target.protocol === "https:" ? target.hostname : `the app that opens ${target.protocol} links`;
    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource"]
      .filter((name) => params.has(name))
      .map((name) => `<input type="hidden" name="${name}" value="${escape(params.get(name)!)}">`)
      .join("");
    return page(
      problem ? 401 : 200,
      `Connect ${client.name} to Postline`,
      `<p>It will be able to see, schedule, change and cancel posts on your accounts. Scheduled posts are published publicly.</p>
<p>You'll be sent back to <strong>${escape(where)}</strong>. Only continue if you started this yourself.</p>
<form method="post" action="${escape(this.path)}/authorize">${hidden}
<label for="key">Your Postline key</label>
<input id="key" name="key" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false" placeholder="pl_..." autofocus${problem ? ' aria-invalid="true" aria-describedby="problem"' : ""}>
${problem ? `<p id="problem" role="alert">${escape(problem)}</p>` : ""}
<button name="action" value="connect">Connect</button>
<button name="action" value="cancel" class="quiet">Cancel</button>
</form>
<p class="note">The key stays here. ${escape(client.name)} gets its own access, which ends if the key is revoked.</p>`,
    );
  }

  private exchange(params: Map<string, string>): OAuthReply {
    const clientId = params.get("client_id") ?? "";
    if (!this.forUs(params.get("resource"))) throw new OAuthError("invalid_target", `resource must be ${this.resource}`);
    switch (params.get("grant_type")) {
      case "authorization_code":
        return this.redeem(params, clientId);
      case "refresh_token":
        return this.refresh(params.get("refresh_token") ?? "", clientId);
      default:
        throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
    }
  }

  private redeem(params: Map<string, string>, clientId: string): OAuthReply {
    const invalid = new OAuthError("invalid_grant", "the code is not valid or has expired");
    const code = this.codes.get(hash(params.get("code") ?? ""));
    const now = this.now();
    if (!code || code.expiresAt <= now || code.clientId !== clientId) throw invalid;
    if (code.grantId) {
      // Used twice: someone else may hold it, so what it gave out ends too.
      this.drop(code.grantId);
      throw invalid;
    }
    const redirectUri = params.get("redirect_uri");
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) throw invalid;
    const verifier = params.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !same(createHash("sha256").update(verifier).digest("base64url"), code.challenge)) throw invalid;
    if (!this.options.access.principal(code.keyId)) throw invalid;
    const grant: Grant = { id: randomBytes(GRANT_ID_LENGTH / 2).toString("hex"), keyId: code.keyId, clientId, clientName: code.clientName, createdAt: new Date(now).toISOString(), access: [], refresh: [] };
    code.grantId = grant.id;
    this.options.log(`oauth: key ${code.keyId} connected ${JSON.stringify(code.clientName)}`);
    return this.issue(grant, now);
  }

  private refresh(given: string, clientId: string): OAuthReply {
    const invalid = new OAuthError("invalid_grant", "the refresh token is not valid; sign in again");
    const wanted = hash(given);
    const now = this.now();
    // The token names its sign-in, so an old one is recognised without keeping its hash.
    const grant = given.startsWith(REFRESH_PREFIX) ? this.grants.get(given.slice(REFRESH_PREFIX.length, REFRESH_PREFIX.length + GRANT_ID_LENGTH)) : undefined;
    if (!grant || grant.clientId !== clientId || !this.options.access.principal(grant.keyId)) throw invalid;
    const used = grant.refresh.find((r) => same(r.hash, wanted));
    if (!used || used.expiresAt <= now || (used.usedAt !== undefined && now - used.usedAt > REUSE_GRACE_MS)) {
      this.options.log(`oauth: an old refresh token was used, so ${JSON.stringify(grant.clientName)} (key ${grant.keyId}) has to sign in again`);
      this.drop(grant.id);
      throw invalid;
    }
    used.usedAt ??= now;
    return this.issue(grant, now);
  }

  private issue(grant: Grant, now: number): OAuthReply {
    const access = token("pla_");
    const refresh = token(REFRESH_PREFIX + grant.id);
    grant.access.push({ hash: hash(access), expiresAt: now + ACCESS_MS });
    grant.refresh.push({ hash: hash(refresh), expiresAt: now + REFRESH_MS });
    this.grants.set(grant);
    this.save();
    return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: SCOPE });
  }

  private drop(grantId: string): void {
    this.grants.delete(grantId);
    this.save();
  }

  private save(): void {
    this.grants.save(this.now(), new Set(this.options.access.keys().map((k) => k.id)));
  }

  private forUs(resource: string | undefined): boolean {
    return resource === undefined || resource === this.resource || resource === `${this.resource}/`;
  }

  private now(): number {
    return this.options.clock().getTime();
  }
}

function json(status: number, value: unknown): OAuthReply {
  return { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(value) };
}

const STYLE = `:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:0 auto;padding:3rem 1.25rem}h1{font-size:1.4rem;line-height:1.25;overflow-wrap:anywhere}label{display:block;font-weight:600;margin-top:1.5rem}input{box-sizing:border-box;width:100%;font:inherit;padding:.7rem;margin:.4rem 0 1rem;border:1px solid #888;border-radius:6px}button{font:inherit;font-weight:600;padding:.7rem 1.2rem;border:1px solid #1a1a1a;border-radius:6px;background:#1a1a1a;color:#fff;cursor:pointer}button.quiet{background:none;color:inherit;border-color:#888}[role=alert]{color:#b3261e;font-weight:600;margin-top:0}.note{font-size:.9rem;margin-top:1.5rem}@media(prefers-color-scheme:dark){button{background:#fff;color:#1a1a1a;border-color:#fff}[role=alert]{color:#ffb4ab}}`;
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");

/** No form-action rule: browsers apply it to the redirect back to the app as well. */
function page(status: number, title: string, html: string): OAuthReply {
  return {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; frame-ancestors 'none'; base-uri 'none'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main><h1>${escape(title)}</h1>${html}</main></body></html>`,
  };
}
