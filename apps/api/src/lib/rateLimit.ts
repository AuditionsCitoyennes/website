// A small in-memory, fixed-window rate limiter — a first line for the one
// public form that sends emails to addresses typed by strangers (its limits
// that must hold across restarts are counted in the database), and the place
// reads' misses. Per process: enough for a single API instance; a shared
// store would be needed beyond that.

interface Window {
  until: number;
  count: number;
}

const windows = new Map<string, Window>();
// Bounded, so a flood of new addresses can neither grow it without end nor
// make each request pay for scanning it.
const MAX_KEYS = 50_000;
let lastPrune = 0;

function hit(w: Window, max: number): boolean {
  if (w.count >= max) return false;
  w.count++;
  return true;
}

/**
 * Counts one more hit for `key`; false once it has had `max` hits within the
 * current `windowMs`.
 */
export function allowHit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const w = windows.get(key);
  if (w && w.until > now) return hit(w, max);
  // A new window goes to the end: the map stays ordered by window start, so
  // the oldest are evicted first.
  windows.delete(key);
  windows.set(key, { until: now + windowMs, count: 1 });
  if (now - lastPrune > 60_000) {
    lastPrune = now;
    for (const [k, v] of windows) if (v.until <= now) windows.delete(k);
  }
  while (windows.size > MAX_KEYS) windows.delete(windows.keys().next().value!);
  return true;
}

/** One limit a request is counted against: `n` more hits on `key`, at most `max` per `windowMs`. */
export interface HitRule {
  key: string;
  n: number;
  max: number;
  windowMs: number;
}

/**
 * Counts the hits of every rule, all or none: 0 when they all fit in their
 * current windows (then counted), else how many ms until the latest of the
 * refusing windows ends (nothing counted).
 */
export function takeHits(rules: readonly HitRule[]): number {
  const now = Date.now();
  let waitMs = 0;
  for (const r of rules) {
    const w = windows.get(r.key);
    const used = w && w.until > now ? w.count : 0;
    if (used + r.n > r.max) waitMs = Math.max(waitMs, w && w.until > now ? w.until - now : 0);
    // More than a whole window allows: refused for a window.
    if (r.n > r.max) waitMs = Math.max(waitMs, r.windowMs);
  }
  if (waitMs > 0) return waitMs;
  for (const r of rules) {
    for (let i = 0; i < r.n; i++) allowHit(r.key, r.max, r.windowMs);
  }
  return 0;
}

/**
 * Gives back hits that takeHits() counted at `takenAt` for work that never
 * ran (a gate refused it): from the window they were counted in, while it
 * lasts. A window opened since never held them, and keeps its count.
 */
export function refundHits(rules: readonly HitRule[], takenAt: number): void {
  const now = Date.now();
  for (const r of rules) {
    const w = windows.get(r.key);
    if (!w || w.until <= now || w.until - r.windowMs > takenAt) continue;
    w.count = Math.max(0, w.count - r.n);
  }
}

/**
 * Counts the hits of every rule even past its max: work already under way
 * that the visitor caused (a batch split in the middle of a fill). Nothing
 * is refused now; the visitor's next requests pay for it.
 */
export function forceHits(rules: readonly HitRule[]): void {
  for (const r of rules) {
    if (r.n <= 0) continue;
    // One hit, opening a new window if the last one ended; then the rest.
    allowHit(r.key, Number.POSITIVE_INFINITY, r.windowMs);
    const w = windows.get(r.key);
    if (w) w.count += r.n - 1;
  }
}

/** An IPv6 address's eight groups, spelled out in full (one address, one spelling). */
function ipv6Groups(ip: string): string[] {
  const address = ip.split("%")[0].toLowerCase();
  const [head, tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array(8 - front.length - back.length).fill("0"), ...back];
  return groups.map((g) => (parseInt(g, 16) || 0).toString(16));
}

/** The IPv4 address an IPv4-mapped IPv6 address holds, or null. */
function mappedIpv4(ip: string): string | null {
  return /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] ?? null;
}

/**
 * The key a visitor is counted under: their IPv4 address, or the /64 of their
 * IPv6 one (a single connection usually holds a whole /64).
 */
export function clientKey(ip: string): string {
  const mapped = mappedIpv4(ip);
  if (mapped) return mapped;
  if (!ip.includes(":")) return ip;
  return `${ipv6Groups(ip).slice(0, 4).join(":")}::/64`;
}

/**
 * The wider network an IPv6 visitor is counted under as well: its /48 (what
 * one site or one subscriber is usually routed, so many /64 keys). Null for
 * an IPv4 address, whose key is already the address itself.
 */
export function clientNetworkKey(ip: string): string | null {
  if (mappedIpv4(ip) || !ip.includes(":")) return null;
  return `${ipv6Groups(ip).slice(0, 3).join(":")}::/48`;
}
