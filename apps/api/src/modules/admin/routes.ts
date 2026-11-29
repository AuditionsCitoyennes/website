import { randomBytes } from "node:crypto";
import timers from "node:timers/promises";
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
    .regex(/^\d{1,6}$/)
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
 * A password no one knows: the account's owner chooses one through the
 * emailed link. 32 random bytes, after one character of each class a password
 * policy may require.
 */
const unknownPassword = () => `Aa1-${randomBytes(32).toString("base64url")}`;

/** Replaces the account's password; Auth then ends every session of the account. */
async function replacePassword(userId: string): Promise<void> {
  const { error } = await adminClient.auth.admin.updateUserById(userId, {
    password: unknownPassword(),
  });
  if (error) throw new Error(`password replacement: ${error.message}`);
}

/**
 * How long an Auth request already under way may still take to land. Auth
 * checks a session or a ban when a request arrives, then hashes a password
 * before it writes: a sign-in or a password change accepted just before a ban
 * or a replacement lands just after it.
 */
const AUTH_SETTLE_MS = 3_000;

/**
 * The ban that closes an account while it is approved: longer than the
 * approval can last (every call to Auth and the database has a time limit),
 * so that it ends by itself if the approval stops halfway; lifted at the end.
 */
const CLOSED_FOR = "600s";

async function setBan(userId: string, duration: string): Promise<void> {
  const { error } = await adminClient.auth.admin.updateUserById(userId, {
    ban_duration: duration,
  });
  if (error) throw new Error(`ban ${duration}: ${error.message}`);
}

/**
 * Runs `approval` once the account has no session left and a password no
 * one knows, with no sign-in possible in between. Banned, the account can
 * neither sign in nor refresh a session; once the sign-ins already under way
 * have landed, its password is replaced, which ends its sessions; once the
 * password changes those sessions had under way have landed, it is replaced
 * again. The ban is lifted at the end, unless the account was banned before.
 */
async function whileClosed<T>(
  req: FastifyRequest,
  userId: string,
  bannedBefore: boolean,
  approval: () => Promise<T>,
): Promise<T> {
  if (!bannedBefore) await setBan(userId, CLOSED_FOR);
  try {
    await timers.setTimeout(AUTH_SETTLE_MS);
    await replacePassword(userId);
    await timers.setTimeout(AUTH_SETTLE_MS);
    await replacePassword(userId);
    return await approval();
  } finally {
    if (!bannedBefore) {
      // Not lifted: it ends by itself (CLOSED_FOR).
      await setBan(userId, "none").catch((e) => req.log.warn({ err: e, userId }, "ban not lifted"));
    }
  }
}

/** What Auth says of the account: whether it is banned now, how it signs in; null once deleted. */
async function authAccount(
  userId: string,
): Promise<{ banned: boolean; providers: string[] } | null> {
  const { data, error } = await adminClient.auth.admin.getUserById(userId);
  if (error?.status === 404) return null;
  if (error) throw new Error(`account read: ${error.message}`);
  return {
    banned: Date.parse(data.user.banned_until ?? "") > Date.now(),
    providers: (data.user.identities ?? []).map((i) => i.provider),
  };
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
 * (dry run); an account with a password is closed (whileClosed: no session
 * left, a password no one knows); the database gives the role and ends the
 * account's sessions; the journal; then the email (a link to choose the
 * password, or where to sign in).
 */
async function approve(
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<RegistrationDecision | FastifyReply> {
  const check = await approveRegistration(userId, true);
  if (check.outcome !== "approvable") return notDecidable(reply, check.outcome);
  const account = await authAccount(userId);
  if (!account) return notDecidable(reply, "not_found");

  const give = () => approveRegistration(userId, false);
  const done = check.has_password
    ? await whileClosed(req, userId, account.banned, give)
    : await give();
  if (done.outcome !== "approved") return notDecidable(reply, done.outcome);
  invalidateRoles(userId);
  // A password set from one of its sessions between the two reads: replaced
  // too, and those sessions end with it.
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
    await sendApprovalEmail(email, done.username ?? "", link, account.providers.includes("google"));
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
    if (!UUID.safeParse(req.params.userId).success) {
      return reply.badRequest("Identifiant utilisateur invalide");
    }
    // One spelling of the id, for the one-decision-at-a-time rule and the own-account check.
    const userId = req.params.userId.toLowerCase();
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
