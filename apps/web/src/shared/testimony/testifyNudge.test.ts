// The « Témoigner » invitation (testifyNudge.ts), run with `node --import tsx
// --test` (root "test:scripts"): it invites a device that has sent no
// testimony for a week (or ever) and stays calm for about seven days after
// one; the record is one day under "ac-last-testimony" (the day the invitation
// comes back, never the time of the testimony), removed once passed, read
// back with garbage and blocked storage as none.

import assert from "node:assert/strict";
import { test } from "node:test";

const g = globalThis as unknown as { __TEST_TOOLS__: boolean; localStorage?: unknown };
g.__TEST_TOOLS__ = false;
const nudge = await import("./testifyNudge");
const {
  CALM_MS,
  LAST_TESTIMONY_KEY,
  calmUntilDay,
  noteTestimony,
  nudgeDue,
  parseCalmUntil,
  storedLastTestimony,
} = nudge;

/** A wall clock in the middle of a real day. */
const NOW = Date.parse("2026-11-19T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

test("it invites without a record, and a week after the last testimony", () => {
  assert.equal(CALM_MS, 7 * DAY);
  assert.equal(nudgeDue(null, NOW), true);
  assert.equal(nudgeDue(NOW - 60_000, NOW), false);
  assert.equal(nudgeDue(NOW - 6 * DAY, NOW), false);
  assert.equal(nudgeDue(NOW - 7 * DAY + 1, NOW), false);
  assert.equal(nudgeDue(NOW - 7 * DAY, NOW), true);
  assert.equal(nudgeDue(NOW - 40 * DAY, NOW), true);
});

test("a record from a clock set ahead: calm within a day, ignored beyond", () => {
  assert.equal(nudgeDue(NOW + DAY / 2, NOW), false);
  assert.equal(nudgeDue(NOW + 2 * DAY, NOW), true);
});

/** Local midnight of a day. */
const midnight = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

test("the record is a day, garbage reads as none", () => {
  assert.equal(LAST_TESTIMONY_KEY, "ac-last-testimony");
  assert.equal(parseCalmUntil(null), null);
  assert.equal(parseCalmUntil(""), null);
  assert.equal(parseCalmUntil("hier"), null);
  assert.equal(parseCalmUntil("2026-02-30"), null);
  assert.equal(parseCalmUntil("2026-11-19T10:00:00.000Z"), null);
  assert.equal(parseCalmUntil("2026-11-26"), midnight(2026, 11, 26));
  // A week later, as a local day: no hour, minute or second of the testimony.
  const at = new Date(2026, 10, 19, 10, 17, 37, 571).getTime();
  assert.equal(calmUntilDay(at), "2026-11-26");
  assert.equal(calmUntilDay(new Date(2026, 10, 19, 23, 59).getTime()), "2026-11-26");
  assert.equal(calmUntilDay(new Date(2026, 11, 28, 8, 0).getTime()), "2027-01-04");
});

test("a testimony is kept on the device as its day, and read back; blocked storage keeps it for the page", () => {
  const store = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const sent = new Date(2026, 10, 19, 10, 17, 37).getTime();
  try {
    assert.equal(storedLastTestimony(sent), null);
    noteTestimony(sent);
    assert.equal(store.get(LAST_TESTIMONY_KEY), "2026-11-26");
    // Calm until the day comes, then invited again.
    const read = storedLastTestimony(sent + 60_000);
    assert.equal(read, midnight(2026, 11, 26) - CALM_MS);
    assert.equal(nudge.lastTestimonyAt.value, read);
    assert.equal(nudgeDue(read, sent + 60_000), false);
    assert.equal(nudgeDue(read, midnight(2026, 11, 26) - 1), false);
    assert.equal(nudgeDue(read, midnight(2026, 11, 26)), true);
    // Nothing else is written.
    assert.deepEqual([...store.keys()], [LAST_TESTIMONY_KEY]);

    // Once the day has come, the record goes.
    assert.equal(storedLastTestimony(midnight(2026, 11, 26)), null);
    assert.equal(store.size, 0);
    // So does one that cannot be a record: an instant, garbage, too far ahead.
    for (const bad of ["2026-11-19T10:00:00.000Z", "bientôt", "2027-06-01"]) {
      store.set(LAST_TESTIMONY_KEY, bad);
      assert.equal(storedLastTestimony(sent), null, bad);
      assert.equal(store.size, 0, bad);
    }

    g.localStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    assert.equal(storedLastTestimony(), null);
    noteTestimony(sent + DAY);
    assert.equal(nudge.lastTestimonyAt.value, midnight(2026, 11, 27) - CALM_MS);
  } finally {
    delete g.localStorage;
  }
});
