// Small text utilities shared by lint and the channel adapters.

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function graphemeLength(s: string): number {
  let n = 0;
  for (const _ of segmenter.segment(s)) n++;
  return n;
}

export const HASHTAG_RE = /(^|[^\p{L}\p{N}_&/])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu;

export function hashtags(s: string): string[] {
  return [...s.matchAll(HASHTAG_RE)].map((m) => m[2]!);
}

// Explicit URLs, plus bare domains that carry a path (example.com/blog). A bare
// domain without a path is ambiguous ("Node.js") so we leave it alone.
export const LINK_RE =
  /\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]|\b(?:www\.)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>()]*[^\s<>().,;:!?'"]/gi;

export interface FoundLink {
  text: string;
  url: string;
  host: string;
  index: number;
}

export function links(s: string): FoundLink[] {
  const out: FoundLink[] = [];
  for (const m of s.matchAll(LINK_RE)) {
    const text = m[0];
    const url = /^https?:\/\//i.test(text) ? text : `https://${text}`;
    let host = "";
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      continue;
    }
    out.push({ text, url, host, index: m.index ?? 0 });
  }
  return out;
}

export function hostAllowed(host: string, allowed: string[]): boolean {
  return allowed.some((d) => {
    const dom = d.toLowerCase().replace(/^\*\./, "");
    return host === dom || host.endsWith(`.${dom}`);
  });
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;

export function hasEmoji(s: string): boolean {
  return EMOJI_RE.test(s);
}

// UTF-8 text decoded as Latin-1/Windows-1252 shows up as these sequences.
// Catching them before a post goes out is cheaper than editing it after.
const MOJIBAKE_RE = /â€[\u0080-ÿŒ-™]?|Ã[\u0080-¿]|Â[ -¿]|�/;

export function findMojibake(s: string): string | undefined {
  return MOJIBAKE_RE.exec(s)?.[0];
}

export function firstLine(s: string): string {
  return s.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
}

// Bare domains X turns into links even without a path. Only common endings:
// "Node.js" must not count as one.
const X_TLDS = "com|org|net|io|ai|dev|app|co|me|uk|ng|info|xyz|cloud|tech|pro|sh|gg|so|eu|us|de|fr|tv|africa|za|ke|gh|ca|in|news|blog|site|online|store";
const X_TLD_RE = new RegExp(`\\.(?:${X_TLDS})$`, "i");
const BARE_DOMAIN_RE = new RegExp(`(?<![@\\p{L}\\p{N}_.\\-/])(?:[a-z0-9-]+\\.)+(?:${X_TLDS})(?![\\p{L}\\p{N}_-])`, "giu");
const X_URL_LENGTH = 23;
const X_EMOJI_RE = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\p{Regional_Indicator}|\u20E3/u;

const xSingle = (cp: number): boolean =>
  cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037);

/** Length of a post as X counts it: https://docs.x.com/fundamentals/counting-characters */
export function xLength(s: string): number {
  const text = s.normalize("NFC");
  let n = 0;
  let rest = "";
  let last = 0;
  for (const l of links(text)) {
    rest += `${text.slice(last, l.index)}\n`;
    last = l.index + l.text.length;
    // "src/app.tsx/x" looks like a link to us but not to X. When unsure, take the longer count.
    const sure = /^https?:/i.test(l.text) || X_TLD_RE.test(l.host);
    n += (sure ? X_URL_LENGTH : Math.max(X_URL_LENGTH, l.text.length)) - 1; // the newline standing in for the link counts as 1
  }
  rest += text.slice(last);
  rest = rest.replace(BARE_DOMAIN_RE, () => {
    n += X_URL_LENGTH - 1;
    return "\n";
  });
  for (const { segment } of segmenter.segment(rest)) {
    if (X_EMOJI_RE.test(segment)) n += 2;
    else for (const ch of segment) n += xSingle(ch.codePointAt(0)!) ? 1 : 2;
  }
  return n;
}

/** The marker of the first line numbered "1 //" instead of "1.", if there is one. */
export function findSlashList(s: string): string | undefined {
  return /^[^\S\r\n]*(\d+[^\S\r\n]*\/\/)/m.exec(s)?.[1];
}

/** The phrases that appear as whole words, ignoring case, line breaks, apostrophe style and links. */
export function findPhrases(s: string, phrases: string[]): string[] {
  const plain = (t: string) => t.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
  const text = plain(s.replace(LINK_RE, " "));
  return phrases.filter((phrase) => {
    const escaped = plain(phrase).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(text);
  });
}
