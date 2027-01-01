import type { Adapter, AdapterDeps, PublishInput, PublishResult } from "./types.js";
import { deliver, DeliveryUncertainError, expectOk, fetchWithTimeout, finalWhenRejected, PublishError, requireEnv } from "./types.js";
import type { LinkedInChannelConfig } from "../config.js";
import { HASHTAG_RE } from "../text.js";

const API = "https://api.linkedin.com/rest";
// LinkedIn versions its REST API monthly and retires versions after about a
// year. Override with `version:` in the channel config when this goes stale.
export const DEFAULT_LINKEDIN_VERSION = "202609";

/** How long to wait for LinkedIn to process an uploaded image. */
const IMAGE_POLLS = 15;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

/** LinkedIn "little text" escaping, keeping hashtags clickable. */
export function toLittleText(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(HASHTAG_RE)) {
    const start = (m.index ?? 0) + m[1]!.length;
    out += text.slice(last, start).replace(RESERVED, (c) => `\\${c}`);
    out += `{hashtag|\\#|${m[2]}}`;
    last = start + 1 + m[2]!.length;
  }
  out += text.slice(last).replace(RESERVED, (c) => `\\${c}`);
  return out;
}

export function linkedin(name: string, cfg: LinkedInChannelConfig, deps: AdapterDeps): Adapter {
  const org = cfg.organization;
  const person = cfg.person;
  if (!org && !person) throw new PublishError(`${name}: set "organization" (page ID) or "person"`);
  const author = org ? `urn:li:organization:${org}` : `urn:li:person:${person}`;
  const version = cfg.version ?? DEFAULT_LINKEDIN_VERSION;
  const tokenEnv = cfg.tokenEnv ?? "LINKEDIN_ACCESS_TOKEN";

  /** A post made from an image LinkedIn then fails to process goes out without it, so wait until it is ready. */
  async function waitForImage(urn: string, headers: Record<string, string>): Promise<void> {
    for (let i = 0; i < IMAGE_POLLS; i++) {
      if (i > 0) await sleep(deps.pollMs ?? 1000);
      const res = await fetchWithTimeout(deps, `${API}/images/${encodeURIComponent(urn)}`, { headers }, `${name}: image processing`);
      // Member tokens and some page roles may upload and post an image but not read
      // it back, so a 403 here can't block them. The upload itself succeeded.
      if (res.status === 403) return;
      const { status } = (await (await expectOk(res, `${name}: image processing`)).json()) as { status?: string };
      if (status === "AVAILABLE") return;
      if (status === "PROCESSING_FAILED") {
        const error = new PublishError(`${name}: LinkedIn could not process the image (too large, or not a valid PNG or JPEG)`);
        error.permanent = true;
        throw error;
      }
    }
    throw new PublishError(`${name}: LinkedIn is still processing the image; nothing was posted`);
  }

  return {
    publish: ({ text, image }: PublishInput): Promise<PublishResult> => finalWhenRejected(async () => {
      const token = requireEnv(deps.env, tokenEnv, name);
      const headers = {
        Authorization: `Bearer ${token}`,
        "LinkedIn-Version": version,
        "X-Restli-Protocol-Version": "2.0.0",
        "Content-Type": "application/json",
      };

      let media: { id: string; altText?: string } | undefined;
      if (image) {
        const init = await expectOk(
            await fetchWithTimeout(deps, `${API}/images?action=initializeUpload`, {
            method: "POST",
            headers,
            body: JSON.stringify({ initializeUploadRequest: { owner: author } }),
            }, `${name}: image upload init`),
          `${name}: image upload init`,
        );
        const { value } = (await init.json()) as { value: { uploadUrl: string; image: string } };
        await expectOk(
            await fetchWithTimeout(deps, value.uploadUrl, {
            method: "PUT",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": image.mime },
            body: new Uint8Array(image.bytes),
            }, `${name}: image upload`),
          `${name}: image upload`,
        );
        await waitForImage(value.image, headers);
        media = { id: value.image, altText: image.alt.slice(0, 4086) };
      }

      const body = {
        author,
        commentary: toLittleText(text),
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
        ...(media ? { content: { media } } : {}),
      };
      // LinkedIn has no idempotency key, so an unclear result must not be retried.
      return deliver(`${name}: create post`, async () => {
        const res = await expectOk(
          await fetchWithTimeout(deps, `${API}/posts`, { method: "POST", headers, body: JSON.stringify(body) }, `${name}: create post`),
          `${name}: create post`,
        );
        const id = res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? "";
        if (!id) throw new DeliveryUncertainError(`${name}: LinkedIn accepted the post but returned no id`);
        return { id, url: `https://www.linkedin.com/feed/update/${id}/` };
      });
    }),
  };
}
