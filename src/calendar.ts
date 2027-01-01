import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import type { Post } from "./content.js";
import { addDays, nextWeekday, weekdayOf, zonedToUtc, localDate, humanLabel } from "./time.js";

export interface Slot {
  date: string;
  time: string;
  at: Date;
  label: string;
  posts: Post[];
}

/** Start of the posting week that contains or follows `from`. */
export function weekStart(cfg: Config, from: string): string {
  return nextWeekday(from, cfg.schedule.weekStartsOn);
}

export function nextWeekStart(cfg: Config, now: Date): string {
  const today = localDate(now, cfg.timezone);
  return weekStart(cfg, addDays(today, 1));
}

/** The posting week that `date` falls in, as its first day. */
export function weekOf(cfg: Config, date: string): string {
  return weekStart(cfg, addDays(date, -6));
}

export function slotsForWeek(cfg: Config, start: string, posts: Post[] = []): Slot[] {
  return slotsBetween(cfg, start, addDays(start, 6), posts);
}

/** Every configured slot from `from` to `to`, both included. */
export function slotsBetween(cfg: Config, from: string, to: string, posts: Post[] = []): Slot[] {
  const slots: Slot[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (!cfg.schedule.days.includes(weekdayOf(date))) continue;
    for (const time of cfg.schedule.times) {
      const at = zonedToUtc(date, time, cfg.timezone);
      slots.push({
        date,
        time,
        at,
        label: humanLabel(at, cfg.timezone),
        posts: posts.filter((p) => p.when?.getTime() === at.getTime()),
      });
    }
  }
  return slots;
}

/** Posts, drafts included, that already hold this minute on any of `channels`. */
export function postsInSlot(posts: Post[], channels: string[], when: Date): Post[] {
  const minute = Math.floor(when.getTime() / 60_000);
  return posts.filter((p) => p.when && Math.floor(p.when.getTime() / 60_000) === minute && p.channels.some((ch) => channels.includes(ch)));
}

/** Where `postline plan` puts the post for a slot: a folder per posting week, a file per slot. */
export function slotFile(cfg: Config, week: string, date: string, time: string): string {
  return join(cfg.postsDir, week, `${date}-${time.replace(":", "")}.md`);
}

const STUB = (at: string, channels: string[]) => `---
at: ${at}
status: draft
channels: [${channels.join(", ")}]
topic:
card:
  layout: rows
  eyebrow:
  headline:
    - First line of the headline,
    - second line in the accent colour.
  items:
    - title:
      note:
  footer:
---

Hook line goes here.

`;

/** Writes a draft file for every empty slot. Returns the paths created. */
export function planWeek(cfg: Config, start: string, posts: Post[]): string[] {
  const created: string[] = [];
  for (const slot of slotsForWeek(cfg, start, posts)) {
    if (slot.posts.length > 0) continue;
    const file = slotFile(cfg, start, slot.date, slot.time);
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) continue;
    writeFileSync(file, STUB(`${slot.date} ${slot.time}`, Object.keys(cfg.channels)));
    created.push(file);
  }
  return created;
}
