import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isSafeFileStem } from "../path.js";

// Who may use the MCP server, and which projects each key can reach. Only a
// hash of each key is stored, so the file can't be used to sign in.

export interface ProjectRef {
  /** Prefix of every account and post id from this project. */
  id: string;
  path: string;
}

export interface KeyRecord {
  id: string;
  user: string;
  hash: string;
  projects: ProjectRef[];
  createdAt: string;
}

export interface Principal {
  user: string;
  keyId: string;
  projects: ProjectRef[];
}

export class AccessError extends Error {}

const PREFIX = "pl_";

export function defaultAccessFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.POSTLINE_MCP_ACCESS ?? join(homedir(), ".config", "postline", "mcp-access.json");
}

const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");

function isProject(value: unknown): value is ProjectRef {
  if (typeof value !== "object" || value === null) return false;
  const { id, path } = value as Record<string, unknown>;
  return typeof id === "string" && isSafeFileStem(id) && typeof path === "string" && isAbsolute(path);
}

function isKey(value: unknown): value is KeyRecord {
  if (typeof value !== "object" || value === null) return false;
  const k = value as Record<string, unknown>;
  return (
    typeof k.id === "string" &&
    typeof k.user === "string" &&
    isSafeFileStem(k.user) &&
    typeof k.hash === "string" &&
    /^[0-9a-f]{64}$/.test(k.hash) &&
    typeof k.createdAt === "string" &&
    Array.isArray(k.projects) &&
    k.projects.every(isProject)
  );
}

const principalOf = (k: KeyRecord): Principal => ({ user: k.user, keyId: k.id, projects: k.projects });

export class AccessStore {
  constructor(readonly file: string) {}

  /** Read on every request, so a revoked key stops working at once. */
  keys(): KeyRecord[] {
    if (!existsSync(this.file)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      throw new AccessError(`could not read ${this.file}: ${(error as Error).message}`);
    }
    const keys = (parsed as { version?: unknown; keys?: unknown } | null)?.keys;
    if ((parsed as { version?: unknown } | null)?.version !== 1 || !Array.isArray(keys) || !keys.every(isKey)) {
      throw new AccessError(`${this.file} is not a valid postline MCP access file`);
    }
    return keys;
  }

  /** Returns the key itself once; only its hash is kept. */
  create(user: string, projects: ProjectRef[]): { key: string; record: KeyRecord } {
    if (!isSafeFileStem(user)) throw new AccessError("the user name may contain only letters, numbers, dot, underscore and hyphen");
    if (projects.length === 0) throw new AccessError("name at least one project folder");
    if (new Set(projects.map((p) => p.id)).size !== projects.length) {
      throw new AccessError("two projects would share an id; name them, e.g. acme=/srv/acme/social");
    }
    const key = PREFIX + randomBytes(32).toString("base64url");
    const record: KeyRecord = { id: randomBytes(8).toString("hex"), user, hash: hashKey(key), projects, createdAt: new Date().toISOString() };
    this.change((keys) => [...keys, record]);
    return { key, record };
  }

  revoke(id: string): boolean {
    if (!this.keys().some((k) => k.id === id)) return false;
    let found = false;
    this.change((keys) => {
      found = keys.some((k) => k.id === id);
      return keys.filter((k) => k.id !== id);
    });
    return found;
  }

  authenticate(header: string | undefined): Principal | undefined {
    const key = /^Bearer +(\S+)$/i.exec(header ?? "")?.[1];
    if (!key) return undefined;
    const given = Buffer.from(hashKey(key), "hex");
    let match: KeyRecord | undefined;
    for (const record of this.keys()) {
      if (timingSafeEqual(given, Buffer.from(record.hash, "hex"))) match = record;
    }
    return match && principalOf(match);
  }

  /** The person behind a key id, for access handed out after the key was checked. */
  principal(keyId: string): Principal | undefined {
    const record = this.keys().find((k) => k.id === keyId);
    return record && principalOf(record);
  }

  /** One change at a time, so a key being created can't bring back one being revoked. */
  private change(edit: (keys: KeyRecord[]) => KeyRecord[]): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    try {
      writeFileSync(tmp, "", { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new AccessError(`another command is changing the keys; try again. If none is running, delete ${tmp}`);
    }
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, keys: edit(this.keys()) }, null, 2) + "\n");
      renameSync(tmp, this.file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
}

/** "/srv/acme" or "acme=/srv/acme/social"; the id defaults to the folder name. */
export function projectRef(value: string, cwd: string): ProjectRef {
  const named = /^([A-Za-z0-9][A-Za-z0-9._-]*)=(.+)$/.exec(value);
  const path = resolve(cwd, named?.[2] ?? value);
  const id = named?.[1] ?? basename(path).toLowerCase();
  if (!isSafeFileStem(id)) throw new AccessError(`"${id}" can't be used as a project id; name it, e.g. acme=${path}`);
  return { id, path };
}
