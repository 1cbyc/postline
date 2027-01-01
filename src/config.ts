import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join, isAbsolute } from "node:path";
import YAML from "yaml";
import { isPathInside } from "./path.js";
import { isValidTimeZone, WEEKDAYS, type Weekday } from "./time.js";
import { DesignError, discoverLayouts, loadTokens, resolveAlias, tokenCss, type TokenMap } from "./design.js";

export type Tone = "ok" | "warn" | "bad" | "neutral";
export type CardSize = "square" | "landscape" | "portrait";
type UnknownRecord = Record<string, unknown>;

export interface BrandColors {
  background: string;
  panel: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  ok: [string, string];
  warn: [string, string];
  bad: [string, string];
}

export interface Brand {
  name: string;
  url?: string;
  logo?: string;
  showName: boolean;
  font: { family: string; url?: string; file?: string };
  colors: BrandColors;
  chips: Record<string, Tone>;
}

export interface Rules {
  maxHashtags: number;
  allowEmoji: boolean;
  allowedLinkDomains: string[];
  hookMaxChars: number;
  requireImage: boolean;
  /** Missing alt text on an image post is an error instead of a warning. */
  requireAlt: boolean;
  topicCooldownDays: number;
  bannedPhrases: string[];
  /** Off makes a line that starts with "1 //" an error; numbered lists are written "1.". */
  allowSlashLists: boolean;
  /** Wording that dates a post ("tomorrow", "this week"). A warning, unless the post sets timely: true. */
  stalePhrases: string[];
}

interface ChannelBase {
  /** Display name for people and tools, e.g. the page name. Never sent to the network. */
  name?: string;
  maxChars?: number;
}

export interface LinkedInChannelConfig extends ChannelBase {
  type: "linkedin";
  organization?: string;
  person?: string;
  version: string;
  tokenEnv: string;
  /** YYYY-MM-DD the access token stops working. LinkedIn tokens can't be inspected, so doctor relies on this. */
  tokenExpires?: string;
}

export interface BlueskyChannelConfig extends ChannelBase {
  type: "bluesky";
  service: string;
  lang: string;
  identifierEnv: string;
  passwordEnv: string;
}

export interface MastodonChannelConfig extends ChannelBase {
  type: "mastodon";
  instance: string;
  visibility: "public" | "unlisted" | "private" | "direct";
  lang: string;
  tokenEnv: string;
  pollMs: number;
}

export interface XChannelConfig extends ChannelBase {
  type: "x";
  /** The account's handle without the @. Used for links, and doctor checks that the token belongs to it. */
  handle?: string;
  /** A ready-made access token. Only used when refreshTokenEnv is not set. */
  tokenEnv: string;
  /** Keep the sign-in alive from this refresh token. Needs clientIdEnv and storage that persists. */
  refreshTokenEnv?: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Allow more than 280 characters. Only accounts with X Premium can post them. */
  longPosts: boolean;
}

export interface WebhookChannelConfig extends ChannelBase {
  type: "webhook";
  url: string;
  secretEnv: string;
}

export interface FilesChannelConfig extends ChannelBase {
  type: "files";
  dir: string;
  assetsDir?: string;
  assetsUrl?: string;
}

export type ChannelConfig =
  | LinkedInChannelConfig
  | BlueskyChannelConfig
  | MastodonChannelConfig
  | XChannelConfig
  | WebhookChannelConfig
  | FilesChannelConfig;

export interface DesignConfig {
  /** Flattened design tokens, already alias-resolved. Empty without design.tokens. */
  tokens: TokenMap;
  tokensFile?: string;
  /** Extra CSS appended to every card, built-in or custom. */
  stylesheet?: string;
  /** Custom layouts: layout name -> absolute path of the HTML template. */
  layouts: Record<string, string>;
}

export const NOTIFY_EVENTS = ["failed", "uncertain", "blocked", "doctor"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];
export const NOTIFY_FORMATS = ["json", "slack", "discord", "ntfy"] as const;
export type NotifyFormat = (typeof NOTIFY_FORMATS)[number];

export interface NotifyConfig {
  /** Where alerts go. Webhook URLs are often secrets, so prefer urlEnv. */
  url?: string;
  urlEnv: string;
  format: NotifyFormat;
  /** Signs JSON alerts the same way as the webhook channel, when set. */
  secretEnv: string;
  on: NotifyEvent[];
}

export interface LibraryConfig {
  enabled: boolean;
  /** Folder on this computer where full-quality copies of every card are kept. */
  dir: string;
  /** Device pixel ratio for library copies (1200px wide card x scale). */
  scale: number;
}

export interface Config {
  root: string;
  file: string;
  brand: Brand;
  timezone: string;
  schedule: { days: Weekday[]; times: string[]; weekStartsOn: Weekday };
  postsDir: string;
  outDir: string;
  stateDir: string;
  card: {
    size: CardSize;
    format: "png" | "jpeg";
    quality: number;
    scale: number;
    /** Extra hosts a card may load from while rendering; everything else is blocked. */
    allowedHosts: string[];
  };
  publish: {
    lateMinutes: number;
    maxAttempts: number;
    /** Wait after the first failed attempt; it doubles after each one. */
    retryMinutes: number;
    requestTimeoutMs: number;
  };
  channels: Record<string, ChannelConfig>;
  rules: Rules;
  design: DesignConfig;
  library: LibraryConfig;
  notify?: NotifyConfig;
}

const CHANNEL_TYPES = ["linkedin", "bluesky", "mastodon", "x", "webhook", "files"] as const;
const CARD_SIZES = ["square", "landscape", "portrait"] as const;
const TONES = ["ok", "warn", "bad", "neutral"] as const;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CHANNEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const DEFAULT_COLORS: BrandColors = {
  background: "#0f1115",
  panel: "#161a21",
  border: "#2a303b",
  text: "#eef1f5",
  muted: "#98a1ae",
  accent: "#7cc4ff",
  ok: ["#1f6f4a", "#7fd3a5"],
  warn: ["#8a5a10", "#f0c46a"],
  bad: ["#a83a2c", "#f3907f"],
};

export class ConfigError extends Error {}

function record(value: unknown, label: string): UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${label} must be a mapping`);
  return value as UnknownRecord;
}

function optionalRecord(value: unknown, label: string): UnknownRecord {
  return value == null ? {} : record(value, label);
}

function stringValue(value: unknown, label: string, fallback?: string): string {
  if (value == null && fallback !== undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`${label} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  return value == null ? undefined : stringValue(value, label);
}

function booleanValue(value: unknown, label: string, fallback: boolean): boolean {
  if (value == null) return fallback;
  if (typeof value !== "boolean") throw new ConfigError(`${label} must be true or false`);
  return value;
}

function numberValue(
  value: unknown,
  label: string,
  fallback: number,
  options: { min: number; max: number; integer?: boolean },
): number {
  if (value == null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ConfigError(`${label} must be a finite number`);
  if (options.integer && !Number.isInteger(value)) throw new ConfigError(`${label} must be an integer`);
  if (value < options.min || value > options.max) {
    throw new ConfigError(`${label} must be between ${options.min} and ${options.max}`);
  }
  return value;
}

function stringArray(value: unknown, label: string, fallback: string[] = []): string[] {
  if (value == null) return fallback;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new ConfigError(`${label} must be a list of non-empty strings`);
  }
  return value;
}

function tuple(value: unknown, label: string, fallback: [string, string]): [string, string] {
  if (value == null) return fallback;
  if (!Array.isArray(value) || value.length !== 2 || value.some((item) => typeof item !== "string" || item === "")) {
    throw new ConfigError(`${label} must be [fill, text]`);
  }
  if (value.some((item) => !/^[#(),.%+\-\sA-Za-z0-9]+$/.test(item as string))) {
    throw new ConfigError(`${label} contains unsafe CSS characters`);
  }
  return [value[0] as string, value[1] as string];
}

function httpUrl(value: unknown, label: string): string {
  const text = stringValue(value, label);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new ConfigError(`${label} must be an absolute HTTP or HTTPS URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ConfigError(`${label} must use HTTP or HTTPS`);
  return text;
}

function language(value: unknown, label: string, fallback: string): string {
  const lang = stringValue(value, label, fallback);
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(lang)) throw new ConfigError(`${label} must be a language tag such as en or en-US`);
  return lang;
}

function tokenRef(tokens: TokenMap, value: unknown, label: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return resolveAlias(tokens, value, label);
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }
}

function cssColor(value: unknown, label: string, fallback: string): string {
  const color = stringValue(value, label, fallback);
  if (!/^[#(),.%+\-\sA-Za-z0-9]+$/.test(color)) throw new ConfigError(`${label} contains unsafe CSS characters`);
  return color;
}

function projectPath(root: string, value: unknown, label: string, fallback: string): string {
  const path = resolve(root, stringValue(value, label, fallback));
  if (!isPathInside(root, path)) throw new ConfigError(`${label} must stay inside the project root`);
  return path;
}

function envName(value: unknown, label: string, fallback: string): string {
  const name = stringValue(value, label, fallback);
  if (!ENV_NAME.test(name)) throw new ConfigError(`${label} must be an environment variable name`);
  return name;
}

function optionalMaxChars(value: unknown, label: string): number | undefined {
  return value == null ? undefined : numberValue(value, label, 1, { min: 1, max: 1_000_000, integer: true });
}

function optionalDate(value: unknown, label: string): string | undefined {
  if (value == null) return undefined;
  // YAML reads an unquoted 2026-12-31 as a Date.
  const text = value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : value;
  // Date.parse rolls 2026-02-31 over to March, so check it round-trips.
  const parsed = typeof text === "string" ? new Date(`${text}T00:00:00Z`) : undefined;
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(text) || !parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new ConfigError(`${label} must be a date like 2026-12-31`);
  }
  return text;
}

function normalizeNotify(input: unknown): NotifyConfig | undefined {
  if (input == null || input === false) return undefined;
  const raw = record(input, "notify");
  if (raw.url != null && raw.urlEnv != null) throw new ConfigError("notify must not set both url and urlEnv");
  const format = stringValue(raw.format, "notify.format", "json");
  if (!NOTIFY_FORMATS.includes(format as NotifyFormat)) throw new ConfigError(`notify.format must be one of ${NOTIFY_FORMATS.join(", ")}`);
  const on = stringArray(raw.on, "notify.on", [...NOTIFY_EVENTS]);
  if (on.length === 0 || on.some((event) => !NOTIFY_EVENTS.includes(event as NotifyEvent))) {
    throw new ConfigError(`notify.on must list some of ${NOTIFY_EVENTS.join(", ")}`);
  }
  return {
    ...(raw.url == null ? {} : { url: httpUrl(raw.url, "notify.url") }),
    urlEnv: envName(raw.urlEnv, "notify.urlEnv", "POSTLINE_NOTIFY_URL"),
    format: format as NotifyFormat,
    secretEnv: envName(raw.secretEnv, "notify.secretEnv", "POSTLINE_NOTIFY_SECRET"),
    on: [...new Set(on)] as NotifyEvent[],
  };
}

function normalizeChannel(name: string, input: unknown): ChannelConfig {
  if (!CHANNEL_NAME.test(name)) throw new ConfigError(`channel name "${name}" is not safe`);
  const raw = record(input, `channels.${name}`);
  const typeValue = raw.type ?? name;
  if (typeof typeValue !== "string" || !CHANNEL_TYPES.includes(typeValue as (typeof CHANNEL_TYPES)[number])) {
    throw new ConfigError(`channels.${name}: unknown type "${String(typeValue)}"`);
  }
  const type = typeValue as ChannelConfig["type"];
  const maxChars = optionalMaxChars(raw.maxChars, `channels.${name}.maxChars`);
  const displayName = optionalString(raw.name, `channels.${name}.name`);
  const common = {
    ...(displayName === undefined ? {} : { name: displayName }),
    ...(maxChars === undefined ? {} : { maxChars }),
  };

  switch (type) {
    case "linkedin": {
      const organization = optionalString(raw.organization, `channels.${name}.organization`);
      const person = optionalString(raw.person, `channels.${name}.person`);
      if (Boolean(organization) === Boolean(person)) {
        throw new ConfigError(`channels.${name} must set exactly one of organization or person`);
      }
      const version = stringValue(raw.version, `channels.${name}.version`, "202609");
      if (!/^20\d{4}$/.test(version)) throw new ConfigError(`channels.${name}.version must be YYYYMM`);
      const tokenEnv = envName(raw.tokenEnv, `channels.${name}.tokenEnv`, "LINKEDIN_ACCESS_TOKEN");
      const tokenExpires = optionalDate(raw.tokenExpires, `channels.${name}.tokenExpires`);
      const extra = tokenExpires === undefined ? {} : { tokenExpires };
      if (organization) return { ...common, ...extra, type: "linkedin", organization, version, tokenEnv };
      if (person) return { ...common, ...extra, type: "linkedin", person, version, tokenEnv };
      throw new ConfigError(`channels.${name} must set exactly one of organization or person`);
    }
    case "bluesky":
      return {
        ...common,
        type: "bluesky",
        service: raw.service == null ? "https://bsky.social" : httpUrl(raw.service, `channels.${name}.service`),
        lang: language(raw.lang, `channels.${name}.lang`, "en"),
        identifierEnv: envName(raw.identifierEnv, `channels.${name}.identifierEnv`, "BLUESKY_IDENTIFIER"),
        passwordEnv: envName(raw.passwordEnv, `channels.${name}.passwordEnv`, "BLUESKY_APP_PASSWORD"),
      };
    case "mastodon":
      return {
        ...common,
        type: "mastodon",
        instance: httpUrl(raw.instance, `channels.${name}.instance`),
        visibility: (() => {
          const visibility = stringValue(raw.visibility, `channels.${name}.visibility`, "public");
          if (!["public", "unlisted", "private", "direct"].includes(visibility)) {
            throw new ConfigError(`channels.${name}.visibility must be public, unlisted, private or direct`);
          }
          return visibility as MastodonChannelConfig["visibility"];
        })(),
        lang: language(raw.lang, `channels.${name}.lang`, "en"),
        tokenEnv: envName(raw.tokenEnv, `channels.${name}.tokenEnv`, "MASTODON_ACCESS_TOKEN"),
        pollMs: numberValue(raw.pollMs, `channels.${name}.pollMs`, 1000, { min: 100, max: 60_000, integer: true }),
      };
    case "x": {
      const handle = optionalString(raw.handle, `channels.${name}.handle`)?.replace(/^@/, "");
      if (handle !== undefined && !/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new ConfigError(`channels.${name}.handle must be an X handle such as examplebrand`);
      return {
        ...common,
        type: "x",
        ...(handle === undefined ? {} : { handle }),
        tokenEnv: envName(raw.tokenEnv, `channels.${name}.tokenEnv`, "X_ACCESS_TOKEN"),
        ...(raw.refreshTokenEnv == null ? {} : { refreshTokenEnv: envName(raw.refreshTokenEnv, `channels.${name}.refreshTokenEnv`, "") }),
        clientIdEnv: envName(raw.clientIdEnv, `channels.${name}.clientIdEnv`, "X_CLIENT_ID"),
        clientSecretEnv: envName(raw.clientSecretEnv, `channels.${name}.clientSecretEnv`, "X_CLIENT_SECRET"),
        longPosts: booleanValue(raw.longPosts, `channels.${name}.longPosts`, false),
      };
    }
    case "webhook":
      return {
        ...common,
        type: "webhook",
        url: httpUrl(raw.url, `channels.${name}.url`),
        secretEnv: envName(raw.secretEnv, `channels.${name}.secretEnv`, "POSTLINE_WEBHOOK_SECRET"),
      };
    case "files":
      return {
        ...common,
        type: "files",
        dir: stringValue(raw.dir, `channels.${name}.dir`),
        ...(raw.assetsDir == null ? {} : { assetsDir: stringValue(raw.assetsDir, `channels.${name}.assetsDir`) }),
        ...(raw.assetsUrl == null ? {} : { assetsUrl: stringValue(raw.assetsUrl, `channels.${name}.assetsUrl`) }),
      };
  }
}

export function findConfig(cwd: string, explicit?: string): string {
  if (explicit) {
    const configPath = resolve(cwd, explicit);
    if (!existsSync(configPath)) throw new ConfigError(`config not found: ${configPath}`);
    return configPath;
  }
  for (const name of ["postline.config.yaml", "postline.config.yml"]) {
    const configPath = join(cwd, name);
    if (existsSync(configPath)) return configPath;
  }
  throw new ConfigError(`no postline.config.yaml in ${cwd} (run "postline init" to create one)`);
}

export function loadConfig(cwd: string, explicit?: string): Config {
  const file = findConfig(cwd, explicit);
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ConfigError(`could not parse ${file}: ${(error as Error).message}`);
  }
  return normalizeConfig(raw ?? {}, resolve(file, ".."), file);
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "brand";
}

function userPath(value: string, root: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(root, value);
}

function normalizeDesign(raw: UnknownRecord, root: string): DesignConfig {
  const design: DesignConfig = { tokens: new Map(), layouts: {} };
  try {
    if (raw.tokens != null) {
      design.tokensFile = projectPath(root, raw.tokens, "design.tokens", "");
      if (!existsSync(design.tokensFile)) throw new ConfigError(`design.tokens not found: ${design.tokensFile}`);
      design.tokens = loadTokens(design.tokensFile);
      tokenCss(design.tokens); // name clashes fail here, not halfway through a render
    }
    if (raw.stylesheet != null) {
      design.stylesheet = projectPath(root, raw.stylesheet, "design.stylesheet", "");
      if (!existsSync(design.stylesheet)) throw new ConfigError(`design.stylesheet not found: ${design.stylesheet}`);
    }
    if (raw.templates != null) design.layouts = discoverLayouts(projectPath(root, raw.templates, "design.templates", ""));
  } catch (error) {
    if (error instanceof DesignError) throw new ConfigError(error.message);
    throw error;
  }
  return design;
}

export function normalizeConfig(
  input: unknown,
  root: string,
  file = "<inline>",
  env: NodeJS.ProcessEnv = process.env,
): Config {
  const raw = record(input, "config");
  const design = normalizeDesign(optionalRecord(raw.design, "design"), root);
  const libraryRaw = optionalRecord(raw.library, "library");
  const brandRaw = optionalRecord(raw.brand, "brand");
  const scheduleRaw = optionalRecord(raw.schedule, "schedule");
  const cardRaw = optionalRecord(raw.card, "card");
  const publishRaw = optionalRecord(raw.publish, "publish");
  const rulesRaw = optionalRecord(raw.rules, "rules");
  const colorsRaw = optionalRecord(brandRaw.colors, "brand.colors");
  const fontInput = brandRaw.font;
  const fontRaw = typeof fontInput === "string" ? { family: fontInput } : optionalRecord(fontInput, "brand.font");

  const timezone = stringValue(raw.timezone, "timezone", "UTC");
  if (!isValidTimeZone(timezone)) throw new ConfigError(`unknown timezone "${timezone}"`);

  const days = stringArray(scheduleRaw.days, "schedule.days", ["mon", "tue", "wed", "thu", "fri"]);
  if (days.length === 0) throw new ConfigError("schedule.days must not be empty");
  const normalizedDays = days.map((day) => day.slice(0, 3).toLowerCase());
  if (normalizedDays.some((day) => !WEEKDAYS.includes(day as Weekday))) throw new ConfigError("schedule.days contains an unknown day");
  if (new Set(normalizedDays).size !== normalizedDays.length) throw new ConfigError("schedule.days must not contain duplicates");

  const times = stringArray(scheduleRaw.times, "schedule.times", ["09:00"]);
  if (times.length === 0) throw new ConfigError("schedule.times must not be empty");
  if (times.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) throw new ConfigError("schedule.times must use HH:MM in 24-hour time");
  if (new Set(times).size !== times.length) throw new ConfigError("schedule.times must not contain duplicates");

  const weekStartsOnText = stringValue(scheduleRaw.weekStartsOn, "schedule.weekStartsOn", normalizedDays[0] ?? "mon")
    .slice(0, 3)
    .toLowerCase();
  if (!WEEKDAYS.includes(weekStartsOnText as Weekday)) throw new ConfigError(`schedule.weekStartsOn: unknown day "${weekStartsOnText}"`);

  const channelRaw = optionalRecord(raw.channels, "channels");
  const channels = Object.fromEntries(Object.entries(channelRaw).map(([name, value]) => [name, normalizeChannel(name, value)]));

  const sizeValue = stringValue(cardRaw.size, "card.size", "square");
  if (!CARD_SIZES.includes(sizeValue as CardSize)) throw new ConfigError("card.size must be square, landscape or portrait");
  const formatValue = stringValue(cardRaw.format, "card.format", "png");
  if (formatValue !== "png" && formatValue !== "jpeg") throw new ConfigError("card.format must be png or jpeg");

  for (const key of Object.keys(colorsRaw)) {
    const value = colorsRaw[key];
    colorsRaw[key] = Array.isArray(value)
      ? value.map((v, i) => tokenRef(design.tokens, v, `brand.colors.${key}[${i}]`))
      : tokenRef(design.tokens, value, `brand.colors.${key}`);
  }
  const colors: BrandColors = {
    background: cssColor(colorsRaw.background, "brand.colors.background", DEFAULT_COLORS.background),
    panel: cssColor(colorsRaw.panel, "brand.colors.panel", DEFAULT_COLORS.panel),
    border: cssColor(colorsRaw.border, "brand.colors.border", DEFAULT_COLORS.border),
    text: cssColor(colorsRaw.text, "brand.colors.text", DEFAULT_COLORS.text),
    muted: cssColor(colorsRaw.muted, "brand.colors.muted", DEFAULT_COLORS.muted),
    accent: cssColor(colorsRaw.accent, "brand.colors.accent", DEFAULT_COLORS.accent),
    ok: tuple(colorsRaw.ok, "brand.colors.ok", DEFAULT_COLORS.ok),
    warn: tuple(colorsRaw.warn, "brand.colors.warn", DEFAULT_COLORS.warn),
    bad: tuple(colorsRaw.bad, "brand.colors.bad", DEFAULT_COLORS.bad),
  };

  const chipRaw = optionalRecord(brandRaw.chips, "brand.chips");
  const chips: Record<string, Tone> = { allowed: "ok", detected: "warn", blocked: "bad" };
  for (const [name, value] of Object.entries(chipRaw)) {
    if (typeof value !== "string" || !TONES.includes(value as Tone)) throw new ConfigError(`brand.chips.${name} must be ok, warn, bad or neutral`);
    chips[name] = value as Tone;
  }

  const fontUrl = fontRaw.url == null ? undefined : httpUrl(fontRaw.url, "brand.font.url");
  // Cards may only load over HTTPS while rendering, so an http:// font would never load.
  if (fontUrl && !fontUrl.toLowerCase().startsWith("https://")) throw new ConfigError("brand.font.url must use https://");
  const fontFile = optionalString(fontRaw.file, "brand.font.file");
  if (fontUrl && fontFile) throw new ConfigError("brand.font must not set both url and file");
  const notify = normalizeNotify(raw.notify);
  const brandUrl = optionalString(brandRaw.url, "brand.url");
  const brandLogo = optionalString(brandRaw.logo, "brand.logo");

  return {
    root,
    file,
    timezone,
    brand: {
      name: stringValue(brandRaw.name, "brand.name"),
      ...(brandUrl ? { url: brandUrl } : {}),
      ...(brandLogo ? { logo: brandLogo } : {}),
      showName: booleanValue(brandRaw.showName, "brand.showName", true),
      font: {
        family: stringValue(tokenRef(design.tokens, fontRaw.family, "brand.font.family"), "brand.font.family", "Inter"),
        ...(fontUrl ? { url: fontUrl } : {}),
        ...(fontFile ? { file: fontFile } : {}),
      },
      colors,
      chips,
    },
    schedule: { days: normalizedDays as Weekday[], times, weekStartsOn: weekStartsOnText as Weekday },
    postsDir: projectPath(root, raw.postsDir, "postsDir", "posts"),
    outDir: projectPath(root, raw.outDir, "outDir", "out"),
    stateDir: projectPath(root, raw.stateDir, "stateDir", ".postline"),
    card: {
      size: sizeValue as CardSize,
      format: formatValue,
      quality: numberValue(cardRaw.quality, "card.quality", 90, { min: 1, max: 100, integer: true }),
      scale: numberValue(cardRaw.scale, "card.scale", 2, { min: 1, max: 4 }),
      allowedHosts: stringArray(cardRaw.allowedHosts, "card.allowedHosts").map((host) => {
        const h = host.trim().toLowerCase();
        if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) throw new ConfigError(`card.allowedHosts: "${host}" is not a host name`);
        return h;
      }),
    },
    publish: {
      lateMinutes: numberValue(publishRaw.lateMinutes, "publish.lateMinutes", 180, { min: 0, max: 525_600 }),
      maxAttempts: numberValue(publishRaw.maxAttempts, "publish.maxAttempts", 3, { min: 1, max: 100, integer: true }),
      retryMinutes: numberValue(publishRaw.retryMinutes, "publish.retryMinutes", 5, { min: 1, max: 360 }),
      requestTimeoutMs: numberValue(publishRaw.requestTimeoutMs, "publish.requestTimeoutMs", 30_000, { min: 100, max: 300_000, integer: true }),
    },
    channels,
    rules: {
      maxHashtags: numberValue(rulesRaw.maxHashtags, "rules.maxHashtags", 3, { min: 0, max: 100, integer: true }),
      allowEmoji: booleanValue(rulesRaw.allowEmoji, "rules.allowEmoji", true),
      allowedLinkDomains: stringArray(rulesRaw.allowedLinkDomains, "rules.allowedLinkDomains"),
      hookMaxChars: numberValue(rulesRaw.hookMaxChars, "rules.hookMaxChars", 140, { min: 1, max: 100_000, integer: true }),
      requireImage: booleanValue(rulesRaw.requireImage, "rules.requireImage", false),
      requireAlt: booleanValue(rulesRaw.requireAlt, "rules.requireAlt", false),
      topicCooldownDays: numberValue(rulesRaw.topicCooldownDays, "rules.topicCooldownDays", 14, { min: 0, max: 3650 }),
      bannedPhrases: stringArray(rulesRaw.bannedPhrases, "rules.bannedPhrases"),
      allowSlashLists: booleanValue(rulesRaw.allowSlashLists, "rules.allowSlashLists", true),
      stalePhrases: stringArray(rulesRaw.stalePhrases, "rules.stalePhrases"),
    },
    design,
    library: {
      // CI machines are thrown away after each run, so the library is off there
      // unless a config asks for it explicitly.
      enabled: booleanValue(libraryRaw.enabled, "library.enabled", !env.CI),
      dir: userPath(
        stringValue(libraryRaw.dir, "library.dir", join("~", "Pictures", "postline", slug(stringValue(brandRaw.name, "brand.name")))),
        root,
      ),
      scale: numberValue(libraryRaw.scale, "library.scale", 3, { min: 1, max: 4 }),
    },
    ...(notify ? { notify } : {}),
  };
}
