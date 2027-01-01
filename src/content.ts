import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, basename, extname, resolve } from "node:path";
import YAML from "yaml";
import type { Config, CardSize } from "./config.js";
import { isSafeFileStem } from "./path.js";
import { parseAt } from "./time.js";

type UnknownRecord = Record<string, unknown>;

export interface CardItem {
  title: string;
  note?: string;
  label?: string;
  chip?: string;
}

export type CardData = string | number | boolean | CardData[] | { [key: string]: CardData };

export interface CardSpec {
  /** A built-in layout (rows, grid, statement) or a custom one from design.templates. */
  layout: string;
  eyebrow?: string;
  headline: string[];
  subline?: string;
  items: CardItem[];
  footer?: string;
  size?: CardSize;
  /** Free-form values for custom templates: {{data.price}}, {{#data.tags}}...{{/data.tags}}. */
  data?: Record<string, CardData>;
}

export interface Post {
  id: string;
  file: string;
  at?: string;
  when?: Date;
  channels: string[];
  status: "draft" | "ready";
  /** True only when the file says status: draft (an unknown status also becomes a draft, as an error). */
  declaredDraft: boolean;
  topic?: string;
  /** The post is meant for its date, so wording like "tomorrow" is fine. */
  timely?: boolean;
  body: string;
  variants: Record<string, string>;
  card?: CardSpec;
  image?: string;
  alt?: string;
  /** Set when someone chose to put two posts in one slot; lint then allows the overlap. */
  sharedSlot?: boolean;
  problems: string[];
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const CARD_SIZES = ["square", "landscape", "portrait"] as const;
const BUILT_IN_LAYOUTS = ["rows", "grid", "statement"];

function parseData(value: unknown, path: string, problems: string[], depth = 0): CardData | undefined {
  if (depth > 6) {
    problems.push(`${path} is nested too deeply`);
    return undefined;
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    return value.map((v, i) => parseData(v, `${path}[${i}]`, problems, depth + 1)).filter((v): v is CardData => v !== undefined);
  }
  if (isRecord(value)) {
    const out: Record<string, CardData> = {};
    for (const [k, v] of Object.entries(value)) {
      const parsed = parseData(v, `${path}.${k}`, problems, depth + 1);
      if (parsed !== undefined) out[k] = parsed;
    }
    return out;
  }
  problems.push(`${path} must be text, a number, true/false, a list or a mapping`);
  return undefined;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, label: string, problems: string[]): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") {
    problems.push(`${label} must be a string`);
    return undefined;
  }
  return value;
}

function parseVariants(value: unknown, problems: string[]): Record<string, string> {
  if (value == null) return {};
  if (!isRecord(value)) {
    problems.push("variants must be a mapping of channel names to text");
    return {};
  }
  const variants: Record<string, string> = {};
  for (const [channel, text] of Object.entries(value)) {
    if (typeof text !== "string") problems.push(`variants.${channel} must be a string`);
    else variants[channel] = text;
  }
  return variants;
}

function parseCardItem(value: unknown, index: number, problems: string[]): CardItem | undefined {
  if (typeof value === "string") return { title: value };
  if (!isRecord(value)) {
    problems.push(`card.items[${index}] must be a string or mapping`);
    return undefined;
  }
  const title = optionalString(value.title, `card.items[${index}].title`, problems);
  if (!title) problems.push(`card.items[${index}].title is required`);
  const note = optionalString(value.note, `card.items[${index}].note`, problems);
  const label = optionalString(value.label, `card.items[${index}].label`, problems);
  const chip = optionalString(value.chip, `card.items[${index}].chip`, problems);
  return {
    title: title ?? "",
    ...(note === undefined ? {} : { note }),
    ...(label === undefined ? {} : { label }),
    ...(chip === undefined ? {} : { chip }),
  };
}

function parseCard(value: unknown, problems: string[], customLayouts: string[]): CardSpec | undefined {
  if (value == null) return undefined;
  if (!isRecord(value)) {
    problems.push("card must be a mapping");
    return undefined;
  }
  const headlineValue = value.headline;
  const headline = Array.isArray(headlineValue)
    ? headlineValue.filter((line): line is string => {
        if (typeof line === "string") return true;
        problems.push("card.headline entries must be strings");
        return false;
      })
    : typeof headlineValue === "string"
      ? [headlineValue]
      : [];

  const itemsValue = value.items ?? [];
  if (!Array.isArray(itemsValue)) problems.push("card.items must be a list");
  const items = (Array.isArray(itemsValue) ? itemsValue : [])
    .map((item, index) => parseCardItem(item, index, problems))
    .filter((item): item is CardItem => item !== undefined);

  const defaultLayout = items.length > 0 ? "rows" : "statement";
  const layoutValue = value.layout ?? defaultLayout;
  const known = [...BUILT_IN_LAYOUTS, ...customLayouts.filter((l) => !BUILT_IN_LAYOUTS.includes(l))];
  const layout = typeof layoutValue === "string" && known.includes(layoutValue) ? layoutValue : defaultLayout;
  if (layoutValue !== layout) problems.push(`card.layout "${String(layoutValue)}" is not one of: ${known.join(", ")}`);
  const custom = customLayouts.includes(layout);
  if (headline.length === 0 && !custom) problems.push("card.headline is required when card is set");

  const sizeValue = value.size;
  const size = CARD_SIZES.includes(sizeValue as CardSize) ? (sizeValue as CardSize) : undefined;
  if (sizeValue != null && !size) problems.push(`card.size "${String(sizeValue)}" is not square, landscape or portrait`);

  const eyebrow = optionalString(value.eyebrow, "card.eyebrow", problems);
  const subline = optionalString(value.subline, "card.subline", problems);
  const footer = optionalString(value.footer, "card.footer", problems);
  let data: Record<string, CardData> | undefined;
  if (value.data != null) {
    if (!isRecord(value.data)) problems.push("card.data must be a mapping");
    else data = parseData(value.data, "card.data", problems) as Record<string, CardData>;
  }
  return {
    layout,
    headline,
    items,
    ...(eyebrow === undefined ? {} : { eyebrow }),
    ...(subline === undefined ? {} : { subline }),
    ...(footer === undefined ? {} : { footer }),
    ...(size === undefined ? {} : { size }),
    ...(data === undefined ? {} : { data }),
  };
}

export function splitFrontMatter(src: string): { data: unknown; body: string } {
  const text = src.replace(/^﻿/, "");
  const match = FM_RE.exec(text);
  if (!match) return { data: {}, body: text };
  return { data: YAML.parse(match[1]!) ?? {}, body: match[2]! };
}

export interface PostEdit {
  /** Front matter keys to set; null removes the key. Other keys and comments are kept. */
  front?: Record<string, unknown>;
  body?: string;
}

/** Change a post file's text without disturbing the parts the edit doesn't name. */
export function editPostSource(src: string, edit: PostEdit): string {
  const text = src.replace(/^\uFEFF/, "");
  const match = FM_RE.exec(text);
  const doc = YAML.parseDocument(match ? `${match[1]}\n` : "");
  if (doc.errors.length > 0) throw new Error(`front matter is not valid YAML: ${doc.errors[0]!.message}`);
  for (const [key, value] of Object.entries(edit.front ?? {})) {
    if (value === null) doc.delete(key);
    else doc.set(key, value);
  }
  const front = doc.toString({ lineWidth: 0 });
  const body = edit.body === undefined && match ? match[2]! : `\n${(edit.body ?? text).trim()}\n`;
  return `---\n${front.endsWith("\n") ? front : `${front}\n`}---\n${body}`;
}

export function parsePost(src: string, file: string, cfg: Config): Post {
  const problems: string[] = [];
  let parsed: unknown = {};
  let body = "";
  try {
    ({ data: parsed, body } = splitFrontMatter(src));
  } catch (error) {
    problems.push(`front matter is not valid YAML: ${(error as Error).message}`);
  }
  const data = isRecord(parsed) ? parsed : {};
  if (!isRecord(parsed)) problems.push("front matter must be a mapping");

  const fallbackId = basename(file, extname(file));
  const id = optionalString(data.id, "id", problems) ?? fallbackId;
  if (!isSafeFileStem(id)) problems.push("id must start with a letter or number and contain only letters, numbers, dot, underscore or hyphen");

  const at = optionalString(data.at, "at", problems);
  let when: Date | undefined;
  if (at) {
    try {
      // Slots are whole minutes, so two posts seconds apart still collide.
      when = new Date(Math.floor(parseAt(at, cfg.timezone).getTime() / 60_000) * 60_000);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }

  let channels: string[];
  if (data.channels == null) channels = Object.keys(cfg.channels);
  else if (typeof data.channels === "string") channels = [data.channels];
  else if (Array.isArray(data.channels) && data.channels.every((channel) => typeof channel === "string" && channel !== "")) {
    channels = data.channels;
  } else {
    problems.push("channels must be a channel name or list of channel names");
    channels = [];
  }
  if (new Set(channels).size !== channels.length) problems.push("channels must not contain duplicates");

  let status: Post["status"] = "ready";
  if (data.status === "draft") status = "draft";
  else if (data.status != null && data.status !== "ready") {
    problems.push(`status "${String(data.status)}" is not draft or ready`);
    status = "draft";
  }

  const topic = optionalString(data.topic, "topic", problems);
  const imageValue = optionalString(data.image, "image", problems);
  const alt = optionalString(data.alt, "alt", problems);
  if (data.timely != null && typeof data.timely !== "boolean") problems.push("timely must be true or false");
  if (data.sharedSlot != null && typeof data.sharedSlot !== "boolean") problems.push("sharedSlot must be true or false");
  const card = parseCard(data.card, problems, Object.keys(cfg.design.layouts));
  return {
    id,
    file,
    ...(at === undefined ? {} : { at }),
    ...(when === undefined ? {} : { when }),
    channels,
    status,
    declaredDraft: data.status === "draft",
    ...(topic === undefined ? {} : { topic }),
    ...(data.timely === true ? { timely: true } : {}),
    body: body.trim(),
    variants: parseVariants(data.variants, problems),
    ...(card === undefined ? {} : { card }),
    ...(imageValue === undefined ? {} : { image: resolve(file, "..", imageValue) }),
    ...(alt === undefined ? {} : { alt }),
    ...(data.sharedSlot === true ? { sharedSlot: true } : {}),
    problems,
  };
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name.startsWith("_")) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...walk(path));
    else if (name.endsWith(".md")) out.push(path);
  }
  return out.sort();
}

export function loadPosts(cfg: Config): Post[] {
  return walk(cfg.postsDir).map((file) => parsePost(readFileSync(file, "utf8"), file, cfg));
}

export function cardText(card: CardSpec): string[] {
  const strings = (value: CardData | undefined): string[] => {
    if (typeof value === "string") return [value];
    if (typeof value === "number" || value === true) return [String(value)];
    if (Array.isArray(value)) return value.flatMap(strings);
    return typeof value === "object" ? Object.values(value).flatMap(strings) : [];
  };
  return [
    card.eyebrow,
    ...card.headline,
    card.subline,
    ...card.items.flatMap((item) => [item.title, item.note, item.label, item.chip]),
    card.footer,
    ...strings(card.data),
  ].filter((text): text is string => text !== undefined);
}

export function textFor(post: Post, channel: string): string {
  return (post.variants[channel] ?? post.body).trim();
}

export function displayPath(cfg: Config, file: string): string {
  return relative(cfg.root, file) || file;
}
