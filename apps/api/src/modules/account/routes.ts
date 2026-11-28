import type { FastifyInstance } from "fastify";
import { getRoles, invalidateRoles, requireStandingSession, type AuthUser } from "../../lib/auth";
import { adminClient } from "../../lib/supabase";
import { hasServiceRole } from "../../config";
import { logAudit } from "../../lib/audit";

/** How long after a sign-in the account may be deleted without signing in again. */
const RECENT_SIGN_IN_MS = 15 * 60_000;

/**
 * The `amr` methods that are a sign-in: the person gave their password, came
 * back from Google or their identity provider, or followed a link or typed a
 * code sent to their mailbox.
 */
const SIGN_IN_METHODS = new Set([
  "password",
  "oauth",
  "sso/saml",
  "otp",
  "magiclink",
  "recovery",
  "invite",
  "email/signup",
]);

/**
 * Whether the session's newest sign-in is at most RECENT_SIGN_IN_MS old. Only
 * the methods of SIGN_IN_METHODS count: a renewed token is no sign-in, and
 * neither is a second factor, which a session can enrol and pass by itself.
 */
export function signedInRecently(user: AuthUser, now = Date.now()): boolean {
  const newest = Math.max(
    0,
    ...user.amr.filter((m) => SIGN_IN_METHODS.has(m.method)).map((m) => m.timestamp),
  );
  return newest * 1000 > now - RECENT_SIGN_IN_MS;
}

export default async function meRoutes(app: FastifyInstance) {
  // Current user + role flags. Answered before the second factor: the site
  // reads here that the account holds a role, then asks for the factor.
  app.get(
    "/",
    { preHandler: app.authenticate, config: { beforeSecondFactor: true } },
    async (req) => {
      const roles = await getRoles(req);
      return {
        user: {
          id: req.user.id,
          email: req.user.email,
          metadata: req.user.user_metadata,
        },
        ...roles,
      };
    },
  );

  // Delete the caller's own account. The old app could only clean up roles
  // client-side; with the service role we actually delete the auth user.
  app.delete("/", { preHandler: app.authenticate }, async (req, reply) => {
    if (!hasServiceRole) {
      return reply.code(503).send({
        error:
          "SUPABASE_SERVICE_ROLE_KEY n'est pas configuré — suppression de compte indisponible.",
      });
    }

    // A session token alone is not enough: the person signed in (password,
    // Google, a link from their mailbox) within the last minutes, read from
    // the token, and the session still stands for Auth, asked now.
    if (!signedInRecently(req.user)) {
      return reply.code(401).send({
        error: "Reconnectez-vous pour confirmer la suppression de votre compte.",
        code: "recent_sign_in_required",
      });
    }
    if (!(await requireStandingSession(req, reply))) return reply;

    // The site keeps one super admin at least: its only one cannot leave.
    const { isSuperAdmin } = await getRoles(req);
    if (isSuperAdmin) {
      const { count, error } = await adminClient
        .from("user_roles")
        .select("user_id", { count: "exact", head: true })
        .eq("role", "super_admin");
      if (error || count === null) {
        return reply.internalServerError(error?.message ?? "no count");
      }
      if (count <= 1) {
        return reply.code(409).send({
          error:
            "Vous êtes le seul super-administrateur : nommez-en un autre avant de supprimer votre compte.",
          code: "last_super_admin",
        });
      }
    }

    // The auth user. Its role rows go with it where the database ties
    // user_roles.user_id to the account; the memo is dropped either way.
    const { error } = await adminClient.auth.admin.deleteUser(req.user.id);
    if (error) return reply.internalServerError(error.message);
    invalidateRoles(req.user.id);

    // The account is gone, and so is the caller's session: no actor (the
    // column references auth.users), written with the service client.
    await logAudit(adminClient, req.log, {
      actorId: null,
      action: "account_deleted",
      targetType: "user",
      targetId: req.user.id,
      metadata: { target_email: req.user.email },
    });

    return reply.code(204).send();
  });
}
