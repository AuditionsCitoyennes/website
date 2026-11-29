import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type {
  ApproveRegistrationOutcome,
  ApproveRegistrationResult,
  AppRole,
  PendingRegistration,
  RegistrationDecision,
  RoleWithDetails,
} from "@ac/shared";
import { adminClient } from "../../lib/supabase";
import { config, hasServiceRole } from "../../config";
import { invalidateRoles, requireSuperAdmin } from "../../lib/auth";
import { sendApprovalEmail, sendDeclineEmail } from "../../lib/email/registration";
import { logAudit } from "../../lib/audit";
import { withWholeTestimonies } from "../auditions/service";

// Only the decision: the account, its address and its name are read from the
// database.
const registrationActionSchema = z.object({
  action: z.enum(["approve", "decline"], { error: "Action inconnue (approve ou decline)." }),
});

/** A page of the journal: at most 50 lines, from at most 100,000 lines back. */
const integerParam = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,6}$/, "Entier attendu")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));
const auditPageSchema = z.object({
  limit: integerParam(1, 50).default(10),
  offset: integerParam(0, 100_000).default(0),
});

const UUID = z.string().uuid();

/** Why a decision does not apply to an account, as the super admin reads it. */
const NOT_DECIDABLE: Record<
  Exclude<ApproveRegistrationOutcome, "approvable" | "approved">,
  string
> = {
  not_found: "Ce compte n'existe plus.",
  not_confirmed: "Ce compte n'a pas confirmé son adresse email.",
  not_pending: "Ce compte a déjà un rôle : ce n'est pas une inscription en attente.",
  unverified_identity:
    "Un moyen de connexion de ce compte n'a pas vérifié son adresse email : l'inscription ne peut pas être acceptée.",
};

/** 409: the decision was not taken, nothing was sent and nothing logged. */
function notDecidable(reply: FastifyReply, outcome: ApproveRegistrationOutcome) {
  const code = outcome in NOT_DECIDABLE ? (outcome as keyof typeof NOT_DECIDABLE) : "not_found";
  return reply.code(409).send({ error: NOT_DECIDABLE[code], code });
}

function noServiceRole(reply: FastifyReply) {
  return reply.code(503).send({
    error:
      "SUPABASE_SERVICE_ROLE_KEY n'est pas configuré — administration des comptes indisponible.",
  });
}

/** approve_registration: in a dry run, whether the account can be approved;
 *  otherwise the approval itself (role given, sessions ended). */
async function approveRegistration(
  userId: string,
  dryRun: boolean,
): Promise<ApproveRegistrationResult> {
  const { data, error } = await adminClient.rpc("approve_registration", {
    p_user_id: userId,
    p_dry_run: dryRun,
  });
  if (error) throw new Error(`approve_registration: ${error.message}`);
  return data as unknown as ApproveRegistrationResult;
}

/**
 * A password no one knows, for an account about to be approved: whoever set
 * the one it had (the person, or someone who signed up with their address
 * first) chooses a new one through the emailed link. 32 random bytes, after
 * one character of each class a password policy may require.
 */
const unknownPassword = () => `Aa1-${randomBytes(32).toString("base64url")}`;

async function replacePassword(userId: string): Promise<void> {
  const { error } = await adminClient.auth.admin.updateUserById(userId, {
    password: unknownPassword(),
  });
  if (error) throw new Error(`password replacement: ${error.message}`);
}

/** The link that signs the account in once to choose its password. */
async function choosePasswordLink(email: string): Promise<string> {
  const { data, error } = await adminClient.auth.admin.generateLink({
    type: "recovery",
    email,
    options: { redirectTo: `${config.PUBLIC_APP_URL}/reset-password` },
  });
  if (error || !data.properties?.action_link) {
    throw new Error(`recovery link: ${error?.message ?? "no link"}`);
  }
  return data.properties.action_link;
}

/** Decisions under way, by account: one at a time on an account in this process. */
const decisions = new Map<string, Promise<unknown>>();

async function oneDecisionAt<T>(userId: string, decide: () => Promise<T>): Promise<T> {
  const before = decisions.get(userId) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(decide);
  decisions.set(userId, mine);
  try {
    return await mine;
  } finally {
    if (decisions.get(userId) === mine) decisions.delete(userId);
  }
}

/**
 * Approve, in this order: the database says the account can be approved
 * (dry run); a password it has is replaced; the database gives the role and
 * ends the account's sessions; the journal; then the email (a link to choose
 * the password, or where to sign in with Google).
 */
async function approve(
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<RegistrationDecision | FastifyReply> {
  const check = await approveRegistration(userId, true);
  if (check.outcome !== "approvable") return notDecidable(reply, check.outcome);
  if (check.has_password) await replacePassword(userId);

  const done = await approveRegistration(userId, false);
  if (done.outcome !== "approved") return notDecidable(reply, done.outcome);
  invalidateRoles(userId);
  // A password set between the two reads: replaced too (no session survived the approval).
  if (done.has_password && !check.has_password) await replacePassword(userId);
  if (!done.sessions_ended) req.log.warn({ userId }, "approval: sessions not ended");

  const email = done.email as string;
  await logAudit(adminClient, req.log, {
    actorId: req.user.id,
    action: "registration_approved",
    targetType: "user",
    targetId: userId,
    metadata: { target_email: email, target_username: done.username },
  });

  let emailSent = true;
  try {
    const link = done.has_password ? await choosePasswordLink(email) : null;
    await sendApprovalEmail(email, done.username ?? "", link);
  } catch (e) {
    emailSent = false;
    req.log.warn({ err: e }, "approval email failed");
  }
  return { success: true, action: "approved", emailSent };
}

/**
 * Decline: only a registration (an account with a confirmed address and no
 * role), never the caller's own account. The account is deleted first; the
 * journal and the email follow, with the address the database had.
 */
async function decline(
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<RegistrationDecision | FastifyReply> {
  if (userId === req.user.id) {
    return reply.code(409).send({
      error: "Vous ne pouvez pas refuser votre propre compte.",
      code: "own_account",
    });
  }
  const check = await approveRegistration(userId, true);
  if (check.outcome !== "approvable" && check.outcome !== "unverified_identity") {
    return notDecidable(reply, check.outcome);
  }

  const { error } = await adminClient.auth.admin.deleteUser(userId);
  // Deleted meanwhile by another decision: that one sent the email.
  if (error?.status === 404) return notDecidable(reply, "not_found");
  if (error) throw new Error(`account deletion: ${error.message}`);
  invalidateRoles(userId);

  const email = check.email as string;
  await logAudit(adminClient, req.log, {
    actorId: req.user.id,
    action: "registration_declined",
    targetType: "user",
    targetId: userId,
    metadata: { target_email: email, target_username: check.username },
  });

  let emailSent = true;
  try {
    await sendDeclineEmail(email, check.username ?? "");
  } catch (e) {
    emailSent = false;
    req.log.warn({ err: e }, "decline email failed");
  }
  return { success: true, action: "declined", emailSent };
}

export default async function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);

  // ---- Pending registrations (super admin) ----

  // What the account wrote about itself (name, presentation) beside what it
  // cannot write: when it was created and confirmed, how it signs in.
  app.get("/registrations", async (req, reply): Promise<PendingRegistration[] | FastifyReply> => {
    if (!(await requireSuperAdmin(req, reply))) return reply;
    if (!hasServiceRole) return noServiceRole(reply);
    const { data, error } = await adminClient.rpc("registration_candidates");
    if (error) throw new Error(`registration_candidates: ${error.message}`);
    return (data ?? []).map((r) => ({
      user_id: r.user_id,
      email: r.email,
      username: r.username,
      bio: r.bio,
      created_at: r.created_at,
      email_confirmed_at: r.email_confirmed_at,
      providers: r.providers ?? [],
    }));
  });

  // Approve or decline a pending registration.
  app.post<{ Params: { userId: string } }>("/registrations/:userId", async (req, reply) => {
    if (!(await requireSuperAdmin(req, reply))) return reply;

    const parsed = registrationActionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
    }
    const userId = req.params.userId;
    if (!UUID.safeParse(userId).success) {
      return reply.badRequest("Identifiant utilisateur invalide");
    }
    if (!hasServiceRole) return noServiceRole(reply);

    const { action } = parsed.data;
    return oneDecisionAt(userId, () =>
      action === "approve" ? approve(req, reply, userId) : decline(req, reply, userId),
    );
  });

  // ---- Roles ----

  // The roles, with their account's address, name and sign-in methods (super admin).
  app.get("/roles", async (req, reply): Promise<RoleWithDetails[] | FastifyReply> => {
    if (!(await requireSuperAdmin(req, reply))) return reply;
    if (!hasServiceRole) return noServiceRole(reply);
    const { data, error } = await adminClient.rpc("role_holders");
    if (error) throw new Error(`role_holders: ${error.message}`);
    return (data ?? []).map((r) => ({
      id: r.id,
      user_id: r.user_id,
      role: r.role as AppRole,
      created_at: r.created_at,
      email: r.email,
      username: r.username,
      providers: r.providers ?? [],
    }));
  });

  app.delete<{ Params: { id: string } }>("/roles/:id", async (req, reply) => {
    if (!(await requireSuperAdmin(req, reply))) return reply;
    // A non-UUID compared to the uuid column would surface as a raw 500.
    if (!UUID.safeParse(req.params.id).success) {
      return reply.notFound("Rôle introuvable");
    }
    if (!hasServiceRole) return noServiceRole(reply);

    // One statement: the delete itself, never of a super admin's role, and
    // what it removed (for the audit entry) — instead of loading every role
    // to find this one first.
    const { data: role, error } = await adminClient
      .from("user_roles")
      .delete()
      .eq("id", req.params.id)
      .neq("role", "super_admin")
      .select("id, user_id, role")
      .maybeSingle();
    if (error) throw new Error(`role deletion: ${error.message}`);
    // Unknown — or a super admin's, which stays.
    if (!role) return reply.notFound("Rôle introuvable, ou rôle super admin (non supprimable)");
    invalidateRoles(role.user_id);

    await logAudit(adminClient, req.log, {
      actorId: req.user.id,
      action: "role_deleted",
      targetType: "user",
      targetId: role.user_id,
      metadata: { role: role.role },
    });

    return { success: true };
  });

  // ---- One audition, as the reader of the audit log opens it (super admin) ----

  // Whatever its status: a draft is exactly what a super admin wants to look at
  // when the log says an admin has just added it. A draft is not readable
  // through RLS until the policy migration is applied, hence the service
  // client — reached only once the caller is known to be a super admin, and
  // for what that migration lets a super admin read anyway.
  // Explicit testimony columns: `*` would hand out emails and verification
  // tokens, which a preview has no use for.
  app.get<{ Params: { id: string } }>("/auditions/:id", async (req, reply) => {
    if (!(await requireSuperAdmin(req, reply))) return reply;
    // A non-UUID compared to the uuid column would surface as a raw 500.
    if (!UUID.safeParse(req.params.id).success) {
      return reply.notFound("Audition introuvable");
    }
    const client = hasServiceRole ? adminClient : req.supabase;
    const { data, error } = await client
      .from("auditions")
      .select(
        "id, title, date, location, content, status, created_at, testimonies(id, person_name, person_info, content, topics, verification_status, created_at)",
      )
      .eq("id", req.params.id)
      .maybeSingle();
    if (error) throw new Error(`audition preview: ${error.message}`);
    if (!data) {
      // Deleted since the entry was written…
      if (hasServiceRole) return reply.notFound("Audition introuvable");
      // …or, without the service key, a draft that RLS hides: not to be
      // reported as gone.
      return reply.code(503).send({
        error:
          "SUPABASE_SERVICE_ROLE_KEY n'est pas configuré — audition illisible (brouillon) ou supprimée.",
      });
    }
    const whole = await withWholeTestimonies(client, data);
    if (whole.kind === "dbError") throw new Error(`audition preview: ${whole.message}`);
    return whole.audition;
  });

  // ---- Audit log (super admin) ----

  app.get("/audit-log", async (req, reply) => {
    if (!(await requireSuperAdmin(req, reply))) return reply;
    const page = auditPageSchema.safeParse(req.query ?? {});
    if (!page.success) return reply.badRequest("Pagination invalide");
    if (!hasServiceRole) return noServiceRole(reply);
    const { data, error } = await adminClient.rpc("audit_entries", {
      p_limit: page.data.limit,
      p_offset: page.data.offset,
    });
    if (error) throw new Error(`audit_entries: ${error.message}`);
    return data ?? [];
  });
}
