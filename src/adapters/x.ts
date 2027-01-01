import type { Adapter, AdapterDeps, PublishInput, PublishResult } from "./types.js";
import { deliver, DeliveryUncertainError, expectOk, fetchWithTimeout, finalWhenRejected, PublishError } from "./types.js";
import type { XChannelConfig } from "../config.js";
import { expireXToken, xAccessToken, X_API } from "../x-auth.js";

const MAX_IMAGE = 5 * 1024 * 1024;

/** X API v2, signed in as the posting account (OAuth 2.0 user context). */
export function x(name: string, cfg: XChannelConfig, deps: AdapterDeps): Adapter {
  return {
    publish: ({ text, image }: PublishInput): Promise<PublishResult> => finalWhenRejected(async () => {
      if (image && image.bytes.length > MAX_IMAGE) {
        const error = new PublishError(`${name}: image is ${(image.bytes.length / 1024 / 1024).toFixed(1)} MB, X allows 5 MB (set card.format: jpeg or lower card.scale)`);
        error.permanent = true;
        throw error;
      }

      const token = await xAccessToken(name, cfg, deps);
      const post = async (path: string, body: unknown, what: string): Promise<Response> =>
        expectOk(
          await fetchWithTimeout(deps, `${X_API}${path}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }, `${name}: ${what}`),
          `${name}: ${what}`,
        );

      try {
        let mediaId: string | undefined;
        if (image) {
          const res = await post("/media/upload", { media: image.bytes.toString("base64"), media_category: "tweet_image" }, "image upload");
          mediaId = ((await res.json()) as { data?: { id?: string } }).data?.id;
          if (!mediaId) throw new PublishError(`${name}: image upload: X returned no media id`);
          const alt = image.alt.trim();
          if (alt) await post("/media/metadata", { id: mediaId, metadata: { alt_text: { text: alt } } }, "image alt text");
        }

        // X documents no idempotency key, so an unclear result must not be retried.
        return await deliver(`${name}: create post`, async () => {
          const res = await post("/tweets", { text, ...(mediaId ? { media: { media_ids: [mediaId] } } : {}) }, "create post");
          const id = ((await res.json()) as { data?: { id?: string } }).data?.id;
          if (!id) throw new DeliveryUncertainError(`${name}: X accepted the post but returned no id`);
          return { id, url: `https://x.com/${cfg.handle ?? "i/web"}/status/${id}` };
        });
      } catch (error) {
        // A 401 is a clear "not posted". With a refresh token the next attempt gets a new
        // access token, so leave the status out: this failure is worth retrying.
        if (cfg.refreshTokenEnv && error instanceof PublishError && error.status === 401) {
          await expireXToken(cfg, deps, token);
          throw new PublishError(`${error.message}; the next attempt gets a new access token`);
        }
        throw error;
      }
    }),
  };
}
