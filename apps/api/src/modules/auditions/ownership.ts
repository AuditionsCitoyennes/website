import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { hasServiceRole } from "../../config";
import { getRoles, requireAdmin } from "../../lib/auth";

// Who manages what, for the admin routes of auditions and testimonies. The
// routes read every row with the service role and decide here; the database's
// own policies say the same for a signed-in account's token.
//
// A super admin may do everything. A plain admin manages the auditions they
// created (never an online one: those have no author) and, inside them, edits
// the testimonies they created, and deletes those while their witness has not
// validated them. Deleting an own audition takes all its testimonies with it.

/** The signed-in admin a request acts for. */
export interface Actor {
  id: string;
  isSuperAdmin: boolean;
}

/** What the rules read of an audition. */
export interface OwnedAudition {
  created_by: string | null;
  audition_en_ligne: boolean | null;
}

/** What the rules read of a testimony. */
export interface OwnedTestimony {
  created_by: string | null;
  verification_status: string | null;
}

/** Whether the actor sees and manages this audition: lists it, opens it, edits and deletes it, adds to it. */
export function managesAudition(actor: Actor, audition: OwnedAudition): boolean {
  return (
    actor.isSuperAdmin || (audition.audition_en_ligne !== true && audition.created_by === actor.id)
  );
}

/** Whether the actor may edit this testimony of `audition` (its validated words stay locked for everyone). */
export function editsTestimony(
  actor: Actor,
  audition: OwnedAudition,
  testimony: OwnedTestimony,
): boolean {
  return (
    actor.isSuperAdmin || (managesAudition(actor, audition) && testimony.created_by === actor.id)
  );
}

/** Whether the actor may delete this testimony of `audition`. */
export function deletesTestimony(
  actor: Actor,
  audition: OwnedAudition,
  testimony: OwnedTestimony,
): boolean {
  return (
    actor.isSuperAdmin ||
    (editsTestimony(actor, audition, testimony) && testimony.verification_status !== "verified")
  );
}

/** What an admin route answers without the service key (a developer's setup). */
export const ADMIN_UNAVAILABLE = "L'administration n'est pas disponible pour le moment.";

/** What a refused write answers: the database's own message stays in the log. */
export const WRITE_FAILED = "L'enregistrement n'a pas abouti. Réessayez dans un instant.";

/**
 * The actor of an admin route: 403 for an account without an admin role, 503
 * without the service key (every read and write of these routes goes through
 * it). Null once the reply is sent.
 */
export async function adminActor(req: FastifyRequest, reply: FastifyReply): Promise<Actor | null> {
  if (!(await requireAdmin(req, reply))) return null;
  if (!hasServiceRole) {
    reply.serviceUnavailable(ADMIN_UNAVAILABLE);
    return null;
  }
  const { isSuperAdmin } = await getRoles(req);
  return { id: req.user.id, isSuperAdmin };
}

/** The actor of a super-admin route: 403 for anyone else, 503 without the service key. */
export async function superAdminActor(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<Actor | null> {
  const actor = await adminActor(req, reply);
  if (actor && !actor.isSuperAdmin) {
    reply.code(403).send({
      statusCode: 403,
      error: "Forbidden",
      message: "Accès non autorisé",
      code: "forbidden",
    });
    return null;
  }
  return actor;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `id` can be a row's id (anything else is answered 404 before any read). */
export const isUuid = (id: string): boolean => UUID.test(id);

/**
 * The id a creation's row takes from its Idempotency-Key (a UUID), so the
 * same request sent twice (a double click, a retry after a lost answer)
 * creates one row, the second answered 409. The id is derived from the key
 * and the account: one account's keys never name another account's rows.
 * Undefined when the header is absent; null when it is not a UUID (answered
 * 400).
 */
export function idempotencyKey(req: FastifyRequest, actorId: string): string | null | undefined {
  const value = req.headers["idempotency-key"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isUuid(value)) return null;
  const hex = createHash("sha256").update(`${actorId}:${value.toLowerCase()}`).digest("hex");
  // A version 8 UUID (RFC 9562: its bits are the application's).
  const variant = "89ab".charAt(parseInt(hex.charAt(16), 16) & 3);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The answer to an Idempotency-Key that is not a UUID. */
export const BAD_IDEMPOTENCY_KEY = "En-tête Idempotency-Key invalide : un UUID est attendu.";
