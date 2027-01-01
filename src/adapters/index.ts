import type { ChannelConfig } from "../config.js";
import type { Adapter, AdapterDeps } from "./types.js";
import { linkedin } from "./linkedin.js";
import { bluesky } from "./bluesky.js";
import { mastodon } from "./mastodon.js";
import { webhook } from "./webhook.js";
import { files } from "./files.js";
import { x } from "./x.js";
import { graphemeLength, xLength } from "../text.js";

export * from "./types.js";

export function createAdapter(name: string, cfg: ChannelConfig, deps: AdapterDeps): Adapter {
  switch (cfg.type) {
    case "linkedin":
      return linkedin(name, cfg, deps);
    case "bluesky":
      return bluesky(name, cfg, deps);
    case "mastodon":
      return mastodon(name, cfg, deps);
    case "x":
      return x(name, cfg, deps);
    case "webhook":
      return webhook(name, cfg, deps);
    case "files":
      return files(name, cfg, deps);
  }
}

export interface Limit {
  max: number;
  graphemes: boolean;
  /** X's own count: links are 23, emoji and most non-Latin characters 2. */
  weighted?: boolean;
}

/** X's limits: for everyone, and for accounts with X Premium (channels with longPosts). */
export const X_MAX = 280;
export const X_LONG_MAX = 25_000;

/** Length of a text the way the channel counts it. */
export function textLength(limit: Limit, text: string): number {
  if (limit.weighted) return xLength(text);
  return limit.graphemes ? graphemeLength(text) : text.length;
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Code-unit index where a text passes the channel's limit, or undefined when it fits. */
export function overflowIndex(limit: Limit, text: string): number | undefined {
  if (textLength(limit, text) <= limit.max) return undefined;
  const cuts = [0, ...Array.from(segmenter.segment(text), (s) => s.index + s.segment.length)];
  let lo = 0;
  let hi = cuts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (textLength(limit, text.slice(0, cuts[mid])) <= limit.max) lo = mid;
    else hi = mid;
  }
  return cuts[lo];
}

/** Longest alt text X takes. */
export const X_ALT_MAX = 1000;

export function channelLimit(cfg: ChannelConfig): Limit {
  const override = cfg.maxChars;
  switch (cfg.type) {
    case "linkedin":
      return { max: override ?? 3000, graphemes: false };
    case "bluesky":
      return { max: override ?? 300, graphemes: true };
    case "mastodon":
      return { max: override ?? 500, graphemes: false };
    case "x":
      // maxChars can only lower it: going past 280 takes longPosts.
      return { max: Math.min(override ?? Infinity, cfg.longPosts ? X_LONG_MAX : X_MAX), graphemes: false, weighted: true };
    default:
      return { max: override ?? 100_000, graphemes: false };
  }
}
