import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { rateLimitFactor } from "../config";
import { requireAdmin } from "./auth";
import { clientKey } from "./rateLimit";
import { visitorIp } from "./visitor";

// Who may send a write, decided before any of its body is read. A POST, PUT,
// PATCH or DELETE is answered from its headers alone unless it is one of the
// writes open to everyone or carries the session of an account that may
// write; and only so many writes are in flight at once, per holder and in
// all, so that bodies sent slowly hold a bounded part of the server. Each
// family of routes has its own places: nothing held on one takes another's.

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The writes anyone may send: the online form, a witness's emailed link. */
const OPEN_WRITES = new Set(["/api/online-testimonies", "/api/verify/:token"]);
/** Supabase Auth's signed hook: the emails of sign-up and password reset. */
const HOOK_WRITES = new Set(["/api/hooks/send-email"]);
/** The writes of any signed-in account, with or without a role: its own account. */
const ACCOUNT_WRITES = new Set(["/api/me"]);

/**
 * How long the body of a write may take to arrive on the routes whose bodies
 * are small (64 KiB at most): past it the request is answered 408 and its
 * connection closed. An admin's write, up to 1.5 MiB, has the server's
 * request timeout.
 */
export const BODY_DEADLINE_MS = 10_000;

/**
 * Writes in flight on each family of routes: in all (`max`), and for one
 * holder (`share`) — a visitor's address, and on the signed-in families the
 * account as well, so that neither one address nor one account sending from
 * many fills a family. `timed`: the body has BODY_DEADLINE_MS to arrive.
 */
export const WRITE_POOLS = {
  open: { max: 64, share: 2, timed: true },
  hook: { max: 16, share: 8, timed: true },
  account: { max: 16, share: 2, timed: true },
  admin: { max: 32, share: 4, timed: false },
} as const;

type Family = keyof typeof WRITE_POOLS;

/** Writes in flight, counted in all and per holder. */
export class WritePool {
  private inFlight = 0;
  private readonly byHolder = new Map<string, number>();

  constructor(
    private readonly max: number,
    private readonly maxPerHolder: number,
  ) {}

  /**
   * A place for one more write held by all of `holders` (its visitor, its
   * account): the function that gives it back, or null when the pool or one
   * holder's share is full.
   */
  take(...holders: string[]): (() => void) | null {
    const count = (holder: string) => this.byHolder.get(holder) ?? 0;
    if (this.inFlight >= this.max || holders.some((h) => count(h) >= this.maxPerHolder)) {
      return null;
    }
    this.inFlight++;
    for (const holder of holders) this.byHolder.set(holder, count(holder) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.inFlight--;
      for (const holder of holders) {
        const left = count(holder) - 1;
        if (left > 0) this.byHolder.set(holder, left);
        else this.byHolder.delete(holder);
      }
    };
  }

  /** How many writes are in flight. */
  get size(): number {
    return this.inFlight;
  }
}

/** A route's pattern without its trailing slash: "/api/me/" is "/api/me". */
function patternOf(req: FastifyRequest): string {
  const url = req.routeOptions.url ?? "";
  return url.length > 1 ? url.replace(/\/+$/, "") : url;
}

/** Whether the request's headers announce a body. */
function announcesBody(req: FastifyRequest): boolean {
  const length = req.headers["content-length"];
  return req.headers["transfer-encoding"] !== undefined || (length !== undefined && length !== "0");
}

const refusal = (statusCode: number, error: string, message: string, code: string) => ({
  statusCode,
  error,
  message,
  code,
});

const LATE_BODY = JSON.stringify(
  refusal(408, "Request Timeout", "La requête a mis trop de temps à arriver.", "body_timeout"),
);
/** Written as it is on the connection: the request it answers was never read to its end. */
const LATE_BODY_ANSWER =
  "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n" +
  `Content-Length: ${Buffer.byteLength(LATE_BODY)}\r\n\r\n${LATE_BODY}`;

/** Answers 408 to a request whose body is still awaited, and closes its connection. */
function endLateBody(req: FastifyRequest, reply: FastifyReply): void {
  const socket = req.raw.socket;
  if (socket.writable && !reply.raw.headersSent) socket.write(LATE_BODY_ANSWER);
  // Its line in the log, written here: this answer is not one of the server's replies, which write theirs.
  req.log.warn(
    { method: req.method, route: req.routeOptions.url, status: 408 },
    "request refused: its body did not arrive in time",
  );
  // Whatever was reading the body is told why it ends.
  req.raw.destroy(
    Object.assign(new Error("request body not received in time"), { statusCode: 408 }),
  );
}

export default fp(async (app, opts: { bodyDeadlineMs?: number }) => {
  const bodyDeadlineMs = opts.bodyDeadlineMs ?? BODY_DEADLINE_MS;
  // Under RATE_LIMITS=relaxed one address (a load campaign's) may fill a pool.
  const pool = ({ max, share }: { max: number; share: number }) =>
    new WritePool(max, Math.min(max, share * rateLimitFactor));
  const pools: Record<Family, WritePool> = {
    open: pool(WRITE_POOLS.open),
    hook: pool(WRITE_POOLS.hook),
    account: pool(WRITE_POOLS.account),
    admin: pool(WRITE_POOLS.admin),
  };

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!WRITE_METHODS.has(req.method)) return;
    // No such route: said at once, whatever the request carries.
    if (req.is404) return reply.notFound();

    const route = patternOf(req);
    let family: Family;
    if (OPEN_WRITES.has(route)) family = "open";
    else if (HOOK_WRITES.has(route)) family = "hook";
    else {
      await app.authenticate(req, reply);
      if (reply.sent) return reply;
      family = ACCOUNT_WRITES.has(route) ? "account" : "admin";
      if (family === "admin" && !(await requireAdmin(req, reply))) return reply;
    }

    // No route reads what a DELETE carries: one that announces a body is not waited for.
    if (req.method === "DELETE" && announcesBody(req)) {
      return reply
        .code(400)
        .send(
          refusal(
            400,
            "Bad Request",
            "Cette requête ne prend pas de contenu.",
            "body_not_expected",
          ),
        );
    }

    const visitor = clientKey(visitorIp(req));
    const signedIn = family === "account" || family === "admin";
    const release = signedIn
      ? pools[family].take(visitor, `account:${req.user.id}`)
      : pools[family].take(visitor);
    if (!release) {
      return reply
        .code(503)
        .header("Retry-After", "1")
        .send(
          refusal(
            503,
            "Service Unavailable",
            "Trop de requêtes en cours. Réessayez dans un instant.",
            "busy",
          ),
        );
    }
    const late = WRITE_POOLS[family].timed
      ? setTimeout(() => {
          if (!req.raw.complete) endLateBody(req, reply);
        }, bodyDeadlineMs).unref()
      : undefined;
    // Given back when the answer is sent, or when the connection ends first.
    const done = () => {
      clearTimeout(late);
      release();
    };
    reply.raw.once("close", done);
    reply.raw.once("finish", done);
  });
});
