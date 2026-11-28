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
// A small body that is held back keeps no place from a newer write: when a
// family is full, the write that has waited longest for its body gives its
// place up.

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The writes anyone may send: the online form, a witness's emailed link. */
const OPEN_WRITES = new Set(["/api/online-testimonies", "/api/verify/:token"]);
/** Supabase Auth's signed hook: the emails of sign-up and password reset. */
const HOOK_WRITES = new Set(["/api/hooks/send-email"]);
/** The writes of any signed-in account, with or without a role: its own account. */
const ACCOUNT_WRITES = new Set(["/api/me"]);

type Family = "open" | "hook" | "account" | "admin";

interface PoolFigures {
  max: number;
  share: number;
  bodyMs: number | null;
}

/**
 * Writes in flight on each family of routes: in all (`max`), and for one
 * holder (`share`) — a visitor's address, and on the signed-in families the
 * account as well, so that neither one address nor one account sending from
 * many fills a family.
 *
 * `bodyMs`: on the families whose bodies are small (64 KiB at most), how long
 * a body may take to arrive; past it the write is answered 408 and its
 * connection closed. Auth posts its hook's body in one piece. An admin's
 * write, up to 1.5 MiB, has the server's request timeout instead.
 *
 * For the form, the link and the hook, `max` bounds the memory that bodies
 * on their way can hold (32 MiB and 16 MiB), not who is served: a full
 * family takes a place back from the write that has waited longest for its
 * body, and refuses a newcomer only when every place is held by a write
 * that arrived whole.
 */
export const WRITE_POOLS: Readonly<Record<Family, PoolFigures>> = {
  open: { max: 512, share: 2, bodyMs: 10_000 },
  hook: { max: 256, share: 8, bodyMs: 3_000 },
  account: { max: 16, share: 2, bodyMs: 10_000 },
  admin: { max: 32, share: 4, bodyMs: null },
};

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
    if (this.full || !this.hasShare(...holders)) return null;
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

  /** Whether every place is taken. */
  get full(): boolean {
    return this.inFlight >= this.max;
  }

  /** Whether each of `holders` has some of its share left. */
  hasShare(...holders: string[]): boolean {
    return holders.every((h) => (this.byHolder.get(h) ?? 0) < this.maxPerHolder);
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

const BUSY = refusal(
  503,
  "Service Unavailable",
  "Trop de requêtes en cours. Réessayez dans un instant.",
  "busy",
);

/** An answer written as it is on a connection whose request was never read to its end, and closes it. */
function unreadAnswer(body: ReturnType<typeof refusal>, headers = ""): string {
  const json = JSON.stringify(body);
  return (
    `HTTP/1.1 ${body.statusCode} ${body.error}\r\nConnection: close\r\n${headers}` +
    "Content-Type: application/json; charset=utf-8\r\n" +
    `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
  );
}

/** Why a write whose body is still awaited is ended: what its client is told, what the log says. */
interface Ending {
  status: number;
  answer: string;
  log: string;
}

/** Its body did not arrive within its family's `bodyMs`. */
const LATE: Ending = {
  status: 408,
  answer: unreadAnswer(
    refusal(408, "Request Timeout", "La requête a mis trop de temps à arriver.", "body_timeout"),
  ),
  log: "request refused: its body did not arrive in time",
};
/** Its family was full and it had waited longest for its body. */
const DISPLACED: Ending = {
  status: 503,
  answer: unreadAnswer(BUSY, "Retry-After: 1\r\n"),
  log: "request refused: its place went to a newer write while its body was awaited",
};

/** Answers a request whose body is still awaited, and closes its connection. */
function endUnread(req: FastifyRequest, reply: FastifyReply, ending: Ending): void {
  const socket = req.raw.socket;
  if (socket.writable && !reply.raw.headersSent) socket.write(ending.answer);
  // Its line in the log, written here: this answer is not one of the server's replies, which write theirs.
  req.log.warn(
    { method: req.method, route: req.routeOptions.url, status: ending.status },
    ending.log,
  );
  // Whatever was reading the body is told why it ends.
  req.raw.destroy(
    Object.assign(new Error("request body no longer awaited"), { statusCode: ending.status }),
  );
}

/**
 * A write that holds a place while its body is awaited: called to take the
 * place back, it ends the write and says true, or says false when the body
 * has arrived since.
 */
type Waiting = () => boolean;

/** Frees the place of the write of `waiting` that has waited longest for its body, if there is one. */
function makeRoom(waiting: Set<Waiting>): void {
  // In the order the places were taken. One whose body has arrived waits no more.
  for (const giveUp of waiting) {
    waiting.delete(giveUp);
    if (giveUp()) return;
  }
}

export default fp(async (app, opts: { pools?: Readonly<Record<Family, PoolFigures>> }) => {
  // The figures of each family: WRITE_POOLS unless a test names smaller ones.
  const figures = opts.pools ?? WRITE_POOLS;
  // Under RATE_LIMITS=relaxed one address (a load campaign's) may fill a pool.
  const pool = ({ max, share }: PoolFigures) =>
    new WritePool(max, Math.min(max, share * rateLimitFactor));
  const pools: Record<Family, WritePool> = {
    open: pool(figures.open),
    hook: pool(figures.hook),
    account: pool(figures.account),
    admin: pool(figures.admin),
  };
  /** The writes of each family that may still await their body, in the order they took their place. */
  const awaited: Record<Family, Set<Waiting>> = {
    open: new Set(),
    hook: new Set(),
    account: new Set(),
    admin: new Set(),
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
    const holders = signedIn ? [visitor, `account:${req.user.id}`] : [visitor];
    // A full family makes room for a newcomer that has some of its share
    // left, so that bodies held back never keep it closed.
    if (pools[family].full && pools[family].hasShare(...holders)) makeRoom(awaited[family]);
    const release = pools[family].take(...holders);
    if (!release) return reply.code(503).header("Retry-After", "1").send(BUSY);

    const { bodyMs } = figures[family];
    let late: NodeJS.Timeout | undefined;
    // Given back when the answer is sent, or when the connection ends first.
    const done = () => {
      clearTimeout(late);
      awaited[family].delete(giveUp);
      release();
    };
    const end = (ending: Ending) => {
      if (req.raw.complete) return false;
      endUnread(req, reply, ending);
      done();
      return true;
    };
    const giveUp = () => end(DISPLACED);
    if (bodyMs !== null) {
      late = setTimeout(() => end(LATE), bodyMs).unref();
      awaited[family].add(giveUp);
    }
    reply.raw.once("close", done);
    reply.raw.once("finish", done);
  });
});
