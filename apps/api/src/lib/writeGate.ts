import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { rateLimitFactor } from "../config";
import { requireAdmin } from "./auth";
import { clientKey } from "./rateLimit";
import { visitorIp } from "./visitor";

// Who may send a write, decided before any of its body is read. A POST, PUT,
// PATCH or DELETE is answered from its headers alone unless it is one of the
// three writes open to everyone or carries the session of an account that
// may write; and only so many writes are in flight at once, per visitor and
// in all, so that bodies sent slowly hold a bounded part of the server.

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The writes anyone may send: the online form, a witness's emailed link, Supabase Auth's signed hook. */
const OPEN_WRITES = new Set([
  "/api/online-testimonies",
  "/api/verify/:token",
  "/api/hooks/send-email",
]);
/** The writes of any signed-in account, with or without a role: its own account. */
const ACCOUNT_WRITES = new Set(["/api/me"]);

/** Writes in flight on the open routes, and on the signed-in ones. */
export const OPEN_WRITES_MAX = 16;
export const SIGNED_IN_WRITES_MAX = 32;
/** Writes in flight for one visitor, in each of the two. */
export const VISITOR_WRITES_MAX = 4;

/** Writes in flight, counted in all and per visitor. */
export class WritePool {
  private inFlight = 0;
  private readonly byVisitor = new Map<string, number>();

  constructor(
    private readonly max: number,
    private readonly maxPerVisitor: number,
  ) {}

  /** A place for one more write of this visitor: the function that gives it back, or null when full. */
  take(visitor: string): (() => void) | null {
    const mine = this.byVisitor.get(visitor) ?? 0;
    if (this.inFlight >= this.max || mine >= this.maxPerVisitor) return null;
    this.inFlight++;
    this.byVisitor.set(visitor, mine + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.inFlight--;
      const left = (this.byVisitor.get(visitor) ?? 1) - 1;
      if (left > 0) this.byVisitor.set(visitor, left);
      else this.byVisitor.delete(visitor);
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

export default fp(async (app) => {
  // Held open bodies on the open routes never take a signed-in write's place.
  // Under RATE_LIMITS=relaxed one address (a load campaign's) may fill a pool.
  const perVisitor = (max: number) => Math.min(max, VISITOR_WRITES_MAX * rateLimitFactor);
  const open = new WritePool(OPEN_WRITES_MAX, perVisitor(OPEN_WRITES_MAX));
  const signedIn = new WritePool(SIGNED_IN_WRITES_MAX, perVisitor(SIGNED_IN_WRITES_MAX));

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!WRITE_METHODS.has(req.method)) return;
    // No such route: said at once, whatever the request carries.
    if (req.is404) return reply.notFound();

    const route = patternOf(req);
    const isOpen = OPEN_WRITES.has(route);
    if (!isOpen) {
      await app.authenticate(req, reply);
      if (reply.sent) return reply;
      if (!ACCOUNT_WRITES.has(route) && !(await requireAdmin(req, reply))) return reply;
    }

    const release = (isOpen ? open : signedIn).take(clientKey(visitorIp(req)));
    if (!release) {
      return reply.code(503).header("Retry-After", "1").send({
        statusCode: 503,
        error: "Service Unavailable",
        message: "Trop de requêtes en cours. Réessayez dans un instant.",
        code: "busy",
      });
    }
    // Given back when the answer is sent, or when the connection ends first.
    reply.raw.once("close", release);
    reply.raw.once("finish", release);
  });
});
