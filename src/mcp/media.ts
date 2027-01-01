import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeFileStem } from "../path.js";
import type { PostImage } from "../manage.js";

// Images uploaded over MCP, held per user until a post uses them. Attaching an
// image copies it into the project, so these can expire.

export const MAX_MEDIA_BYTES = 5_000_000;
/** LinkedIn's limit, the lowest of the supported networks'. */
const MAX_PIXELS = 36_152_320;
const MAX_STORED_BYTES = 250_000_000;
export const MEDIA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MEDIA_ID = /^m_[0-9a-f]{32}$/;

export class MediaError extends Error {}

export interface ImageInfo {
  mime: "image/png" | "image/jpeg";
  width: number;
  height: number;
}

/** What the bytes are, whatever the caller said they were. */
export function inspectImage(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && bytes.toString("latin1", 12, 16) === "IHDR") {
    return { mime: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return undefined;
  for (let i = 2; i + 9 <= bytes.length; ) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    // SOF0..SOF15 carry the size; C4, C8 and CC in that range are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { mime: "image/jpeg", height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  return undefined;
}

export function decodeBase64(value: string): Buffer {
  const text = value.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
  if (text === "" || text.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw new MediaError("data_base64 is not valid base64.");
  return Buffer.from(text, "base64");
}

export interface StoredMedia extends ImageInfo {
  id: string;
  bytes: number;
  expiresAt: Date;
}

export class MediaStore {
  constructor(
    private readonly dir: string,
    private readonly clock: () => Date = () => new Date(),
    private readonly maxStored = MAX_STORED_BYTES,
  ) {}

  save(user: string, bytes: Buffer, mimeType: string, alt?: string): StoredMedia {
    if (bytes.length > MAX_MEDIA_BYTES) throw new MediaError(`The image is ${(bytes.length / 1e6).toFixed(1)} MB and the limit is ${MAX_MEDIA_BYTES / 1e6} MB.`);
    const info = inspectImage(bytes);
    if (!info) throw new MediaError("The file is not a PNG or JPEG image. Postline can only send PNG and JPEG.");
    const claimed = mimeType.toLowerCase() === "image/jpg" ? "image/jpeg" : mimeType.toLowerCase();
    if (claimed !== info.mime) throw new MediaError(`mime_type says ${mimeType}, but the file is ${info.mime}.`);
    if (info.width < 1 || info.height < 1 || info.width * info.height > MAX_PIXELS) {
      throw new MediaError(`The image is ${info.width} x ${info.height} pixels and the limit is ${(MAX_PIXELS / 1e6).toFixed(0)} megapixels.`);
    }
    const folder = this.folder(user);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // The alt text is part of the identity: the same picture can carry two descriptions.
    const id = `m_${createHash("sha256").update(bytes).update("\0").update(alt ?? "").digest("hex").slice(0, 32)}`;
    if (this.sweep(folder, id) + bytes.length > this.maxStored) throw new MediaError("Too many uploaded images are waiting to be used. Older ones expire after 30 days.");
    const now = this.clock();
    this.write(join(folder, `${id}.json`), JSON.stringify({ mime: info.mime, ...(alt ? { alt } : {}), savedAt: now.toISOString() }));
    this.write(join(folder, `${id}.bin`), bytes);
    return { id, ...info, bytes: bytes.length, expiresAt: new Date(now.getTime() + MEDIA_TTL_MS) };
  }

  get(user: string, id: string): PostImage {
    const file = join(this.folder(user), `${id}.bin`);
    if (!MEDIA_ID.test(id) || !existsSync(file) || this.expired(file)) throw new MediaError(`There is no uploaded image ${id}. It may have expired; upload it again with upload_media.`);
    const meta = JSON.parse(readFileSync(file.replace(/\.bin$/, ".json"), "utf8")) as { mime: PostImage["mime"]; alt?: string };
    return { id, mime: meta.mime, bytes: readFileSync(file), ...(meta.alt ? { alt: meta.alt } : {}) };
  }

  private folder(user: string): string {
    assertSafeFileStem(user, "user name");
    return join(this.dir, user);
  }

  private write(file: string, data: string | Buffer): void {
    writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  private expired(file: string): boolean {
    return this.clock().getTime() - statSync(file).mtimeMs > MEDIA_TTL_MS;
  }

  /** Drop expired uploads; returns the bytes held by uploads other than `id`. */
  private sweep(folder: string, id: string): number {
    let held = 0;
    for (const name of readdirSync(folder)) {
      if (!name.endsWith(".bin")) continue;
      const file = join(folder, name);
      if (this.expired(file)) {
        rmSync(file, { force: true });
        rmSync(file.replace(/\.bin$/, ".json"), { force: true });
      } else if (name !== `${id}.bin`) held += statSync(file).size;
    }
    return held;
  }
}
