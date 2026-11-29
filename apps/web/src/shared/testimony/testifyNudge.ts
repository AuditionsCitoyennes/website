// Whether the header's « Témoigner » invites a little more: a visitor who has
// not sent a testimony from this browser for a week (or ever) sees it glow;
// after a testimony is sent (or validated from its email link) it stays calm
// for a week — the API's own pace, « un témoignage par semaine et par
// adresse ».
//
// The only record is the day the invitation comes back, kept on this device
// (localStorage "ac-last-testimony", a date such as "2026-11-26", removed once
// it has passed): nothing is sent anywhere, nothing ties it to an email, an
// account or the time of a testimony. Blocked storage (a private window)
// keeps it for the page alone.
//
// The invitation is a soft violet glow around the button, breathing three
// times after the page shows, then still (AppHeader.vue). The animation moves
// only the opacity of a layer of its own (no layout, no paint once started)
// and ends: a still invitation costs nothing. Under « réduire les
// animations » the still look at once.
//
// Loadable under node (testifyNudge.test.ts). The header (app/), the form and
// the verification page (features/testify) read it: it lives in shared/.

import { ref } from "vue";

/** The device's record: the day its invitation comes back. */
export const LAST_TESTIMONY_KEY = "ac-last-testimony";

/** How long the button stays calm after a testimony. */
export const CALM_MS = 7 * 24 * 60 * 60 * 1000;

/** A record further ahead than this is a clock that was wrong: read as none. */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

/** The record written for a testimony at `now`: the local day a week later. */
export function calmUntilDay(now: number): string {
  const d = new Date(now + CALM_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A kept day ("YYYY-MM-DD"), as the local midnight it starts at, in ms;
 *  anything else is null. */
export function parseCalmUntil(raw: string | null): number | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw ?? "");
  if (!day) return null;
  const [y, m, d] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])];
  const at = new Date(y, m, d);
  return at.getFullYear() === y && at.getMonth() === m && at.getDate() === d ? at.getTime() : null;
}

function forget() {
  try {
    localStorage.removeItem(LAST_TESTIMONY_KEY);
  } catch {
    /* storage blocked: there is nothing kept either */
  }
}

/**
 * The record of this device, as the time of its last testimony the header
 * reads (the day it comes back, a week earlier: never an instant); null when
 * there is none (or no storage). A record that has passed, or that cannot be
 * one, is removed.
 */
export function storedLastTestimony(now: number = Date.now()): number | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(LAST_TESTIMONY_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const until = parseCalmUntil(raw);
  if (until === null || until <= now || until > now + CALM_MS + FUTURE_SLACK_MS) {
    forget();
    return null;
  }
  return until - CALM_MS;
}

/** Whether the invitation shows: the last testimony (ms, or null), and now
 *  (ms). */
export function nudgeDue(last: number | null, now: number): boolean {
  if (last === null || last > now + FUTURE_SLACK_MS) return true;
  return now - last >= CALM_MS;
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage blocked (a private window): it lasts for this page */
  }
}

/** The last testimony from this device, as storedLastTestimony() reads it (ms), or null. */
export const lastTestimonyAt = ref<number | null>(storedLastTestimony());

// Another tab of this site sent one: this one calms down too.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === LAST_TESTIMONY_KEY || e.key === null)
      lastTestimonyAt.value = storedLastTestimony();
  });
}

/** A testimony was sent (or validated) from this device: kept, the button calm. */
export function noteTestimony(now: number = Date.now()) {
  const day = calmUntilDay(now);
  lastTestimonyAt.value = parseCalmUntil(day)! - CALM_MS;
  store(LAST_TESTIMONY_KEY, day);
}
