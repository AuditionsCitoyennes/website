import { STATUS_CODES } from "node:http";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { createTestimonySchema, updateTestimonySchema } from "@ac/shared";
import { guardTestimonies } from "../../lib/guards";
import { sendCached } from "../../lib/httpCache";
import { legacyCache, PUBLIC_CACHE_KEYS, PUBLIC_CACHE_TTL_MS } from "../../lib/publicCache";
import { adminClient } from "../../lib/supabase";
import { auditionForRules, type AuditionForRules } from "../auditions/service";
import {
  adminActor,
  BAD_IDEMPOTENCY_KEY,
  deletesTestimony,
  editsTestimony,
  idempotencyKey,
  isUuid,
  managesAudition,
  superAdminActor,
  WRITE_FAILED,
  type Actor,
} from "../auditions/ownership";
import { AnalysisDisabledError, AnalysisError } from "./analysis";
import {
  analyzeTestimony,
  createTestimony,
  DELETE_MANY_MAX,
  deleteTestimonies,
  deleteTestimony,
  fetchFilterableTestimonies,
  fetchPublicTestimonies,
  fetchRecentOnlineTestimonies,
  fetchTestimoniesForAudition,
  resendVerification,
  testimonyForRules,
  updateTestimony,
  type TestimonyForRules,
} from "./service";

// What an admin is told when trying to edit a testimony its witness verified.
const VERIFIED_LOCKED =
  "Ce témoignage a été vérifié par son auteur : il ne peut plus être modifié.";
const AUDITION_NOT_FOUND = "Audition introuvable";
const NOT_FOUND = "Témoignage introuvable ou accès refusé";
const READ_FAILED = "Les témoignages n'ont pas pu être lus.";

const deleteManySchema = z.object({
  ids: z
    .array(z.string().uuid("Identifiant de témoignage invalide"))
    .min(1, "Aucun témoignage choisi")
    .max(DELETE_MANY_MAX, `${DELETE_MANY_MAX} témoignages au plus à la fois`),
});

const refuse = (reply: FastifyReply, status: number, message: string, code: string) =>
  reply.code(status).send({ statusCode: status, error: STATUS_CODES[status], message, code });

export default async function testimonyRoutes(app: FastifyInstance) {
  // Public list of testimonies (those of published auditions; of an online
  // one only the validated) with audition context, newest first. Powers the
  // Témoignages page list + filters.
  app.get("/", async (req, reply) => {
    // Cached: this whole corpus is identical for every visitor and changes only
    // on admin writes (which invalidate the cache), so we pull it from Supabase
    // at most once per TTL instead of once per page view + window focus — and
    // its 4.75 MB of JSON are serialised and gzipped once per fill, not once
    // per request. `no-cache`: a returning visitor asks whether it changed and
    // is told so in a 304 instead of downloading 1.5 MB again, while an admin's
    // write still shows at the next load.
    // Refused past TESTIMONIES_MAX (lib/guards.ts), or heavier than the
    // legacy family keeps (lib/publicCache.ts): nothing served uncached.
    const res = await legacyCache.response(
      PUBLIC_CACHE_KEYS.testimonies,
      async () => {
        await guardTestimonies();
        return fetchPublicTestimonies();
      },
      { ttlMs: PUBLIC_CACHE_TTL_MS.testimonies },
    );
    return sendCached(req, reply, res, "no-cache");
  });

  // ---- Admin (read and written with the service role, after ownership.ts) ----

  /** The testimony of `id` and its audition, when the actor sees it; null once a 404 (or 500) is sent. */
  async function visible(
    actor: Actor,
    id: string,
    reply: FastifyReply,
    log: FastifyBaseLogger,
  ): Promise<{ testimony: TestimonyForRules; audition: AuditionForRules } | null> {
    if (!isUuid(id)) {
      reply.notFound(NOT_FOUND);
      return null;
    }
    const found = await testimonyForRules(adminClient, id);
    const audition =
      found.kind === "ok" && found.testimony?.audition_id
        ? await auditionForRules(adminClient, found.testimony.audition_id)
        : null;
    const failed =
      found.kind !== "ok" ? found.message : audition?.kind === "dbError" ? audition.message : null;
    if (failed !== null) {
      log.error({ err: failed }, "testimony not read");
      reply.internalServerError(READ_FAILED);
      return null;
    }
    const owner = audition?.kind === "ok" ? audition.audition : null;
    const testimony = found.kind === "ok" ? found.testimony : null;
    if (!testimony || !(owner ? managesAudition(actor, owner) : actor.isSuperAdmin)) {
      reply.notFound(NOT_FOUND);
      return null;
    }
    return {
      testimony,
      // A testimony without an audition: a super admin's alone.
      audition: owner ?? { id: "", created_by: null, audition_en_ligne: null },
    };
  }

  // What the admin list's filters judge, for every testimony the caller
  // manages (a plain admin: those of their own auditions). Fetched once,
  // when the filters are first opened.
  app.get("/admin/filterable", { preHandler: app.authenticate }, async (req, reply) => {
    const actor = await adminActor(req, reply);
    if (!actor) return reply;
    const result = await fetchFilterableTestimonies(
      adminClient,
      actor.isSuperAdmin ? undefined : actor.id,
    );
    if (result.kind === "fetchFailed") {
      req.log.error({ err: result.message }, "filterable testimonies not read");
      return reply.internalServerError(READ_FAILED);
    }
    return result.testimonies;
  });

  // The online testimonies validated in the last 14 days (super admins): to
  // look them over, and remove several at once.
  app.get("/admin/online-recent", { preHandler: app.authenticate }, async (req, reply) => {
    const actor = await superAdminActor(req, reply);
    if (!actor) return reply;
    const result = await fetchRecentOnlineTestimonies(adminClient);
    if (result.kind === "fetchFailed") {
      req.log.error({ err: result.message }, "recent online testimonies not read");
      return reply.internalServerError(READ_FAILED);
    }
    reply.header("Cache-Control", "no-store");
    return result.testimonies;
  });

  // Remove several testimonies at once (super admins): one journal line each.
  app.post("/admin/delete-many", { preHandler: app.authenticate }, async (req, reply) => {
    const actor = await superAdminActor(req, reply);
    if (!actor) return reply;
    const parsed = deleteManySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
    }
    const ids = [...new Set(parsed.data.ids.map((id) => id.toLowerCase()))];
    const result = await deleteTestimonies(adminClient, req.log, actor.id, ids);
    if (result.kind === "dbError") {
      req.log.error({ err: result.message }, "testimonies not deleted");
      return reply.badRequest(WRITE_FAILED);
    }
    return { deleted: result.deleted.length, auditionsDeleted: result.auditionsDeleted };
  });

  // All testimonies of one audition the caller manages, oldest first (admin
  // management view), each saying whether its verification email left.
  app.get<{ Params: { auditionId: string } }>(
    "/for-audition/:auditionId",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      const { auditionId } = req.params;
      if (!isUuid(auditionId)) return reply.notFound(AUDITION_NOT_FOUND);
      const audition = await auditionForRules(adminClient, auditionId);
      if (audition.kind === "dbError") {
        req.log.error({ err: audition.message }, "audition not read");
        return reply.internalServerError(READ_FAILED);
      }
      if (!audition.audition || !managesAudition(actor, audition.audition)) {
        return reply.notFound(AUDITION_NOT_FOUND);
      }
      const result = await fetchTestimoniesForAudition(adminClient, auditionId);
      if (result.kind === "fetchFailed") {
        req.log.error({ err: result.message }, "testimonies not read");
        return reply.internalServerError(READ_FAILED);
      }
      return result.testimonies;
    },
  );

  // Add a testimony to an audition the caller manages; sends a verification
  // email when an email address is provided. An Idempotency-Key (a UUID)
  // gives its id: sent again, it answers 409.
  app.post("/", { preHandler: app.authenticate }, async (req, reply) => {
    const actor = await adminActor(req, reply);
    if (!actor) return reply;
    const key = idempotencyKey(req, actor.id);
    if (key === null) return reply.badRequest(BAD_IDEMPOTENCY_KEY);
    const parsed = createTestimonySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
    }
    const audition = await auditionForRules(adminClient, parsed.data.audition_id);
    if (audition.kind === "dbError") {
      req.log.error({ err: audition.message }, "audition not read");
      return reply.internalServerError(READ_FAILED);
    }
    if (!audition.audition || !managesAudition(actor, audition.audition)) {
      return reply.notFound(AUDITION_NOT_FOUND);
    }
    const result = await createTestimony(adminClient, req.log, actor.id, parsed.data, key);
    if (result.kind === "onlineNeedsEmail") {
      return reply.badRequest(
        "Un email est requis pour un témoignage d'audition en ligne : il n'est publié qu'une fois validé par email.",
      );
    }
    if (result.kind === "duplicate") {
      return refuse(reply, 409, "Ce témoignage a déjà été ajouté.", "already_created");
    }
    if (result.kind === "dbError") {
      req.log.error({ err: result.message }, "testimony not created");
      return reply.badRequest(WRITE_FAILED);
    }
    const { testimony, emailSent, emailError } = result;
    return reply.code(201).send({ testimony, emailSent, emailError });
  });

  // Update a testimony (its author, or a super admin): back to pending with a
  // new link when a displayed field changes; refused once its witness
  // verified it.
  app.patch<{ Params: { id: string } }>(
    "/:id",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      const parsed = updateTestimonySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
      }
      const found = await visible(actor, req.params.id, reply, req.log);
      if (!found) return reply;
      if (!editsTestimony(actor, found.audition, found.testimony)) {
        return refuse(
          reply,
          403,
          "Seuls son auteur et les super administrateurs peuvent modifier ce témoignage.",
          "not_author",
        );
      }
      const result = await updateTestimony(
        adminClient,
        req.log,
        actor.id,
        req.params.id,
        parsed.data,
      );
      if (result.kind === "fetchFailed") {
        req.log.error({ err: result.message }, "testimony not read");
        return reply.internalServerError(READ_FAILED);
      }
      if (result.kind === "notFound") return reply.notFound(NOT_FOUND);
      if (result.kind === "locked") return reply.conflict(VERIFIED_LOCKED);
      if (result.kind === "refused") return reply.badRequest(result.message);
      if (result.kind === "dbError") {
        req.log.error({ err: result.message }, "testimony not updated");
        return reply.badRequest(WRITE_FAILED);
      }
      const { testimony, reverificationSent, needsReverification } = result;
      return { testimony, reverificationSent, needsReverification };
    },
  );

  // Send a pending testimony's verification email again (its author, or a
  // super admin): at most once a minute.
  app.post<{ Params: { id: string } }>(
    "/:id/resend-verification",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      const found = await visible(actor, req.params.id, reply, req.log);
      if (!found) return reply;
      if (!editsTestimony(actor, found.audition, found.testimony)) {
        return refuse(
          reply,
          403,
          "Seuls son auteur et les super administrateurs peuvent renvoyer cet email.",
          "not_author",
        );
      }
      const result = await resendVerification(adminClient, req.log, req.params.id);
      if (result.kind === "fetchFailed") {
        req.log.error({ err: result.message }, "testimony not read");
        return reply.internalServerError(READ_FAILED);
      }
      if (result.kind === "notPending") {
        return refuse(
          reply,
          409,
          "Ce témoignage n'attend pas de validation par email.",
          "not_pending",
        );
      }
      if (result.kind === "recent") {
        return refuse(
          reply.header("Retry-After", "60"),
          429,
          "Le lien de ce témoignage date de moins d'une minute. Réessayez dans un instant.",
          "recently_sent",
        );
      }
      if (result.kind === "failed") {
        return refuse(
          reply,
          502,
          "L'email de vérification n'a pas pu être envoyé. Réessayez plus tard.",
          "email_failed",
        );
      }
      return { sent: true };
    },
  );

  // Delete a testimony (a super admin, or its author while its witness has
  // not validated it); says whether its audition went with it.
  app.delete<{ Params: { id: string } }>(
    "/:id",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      const found = await visible(actor, req.params.id, reply, req.log);
      if (!found) return reply;
      if (!deletesTestimony(actor, found.audition, found.testimony)) {
        return refuse(
          reply,
          403,
          found.testimony.verification_status === "verified"
            ? "Un témoignage vérifié par son auteur ne peut être supprimé que par un super administrateur."
            : "Seuls son auteur et les super administrateurs peuvent supprimer ce témoignage.",
          "not_author",
        );
      }
      const result = await deleteTestimony(adminClient, req.log, actor.id, req.params.id);
      if (result.kind === "dbError") {
        req.log.error({ err: result.message }, "testimony not deleted");
        return reply.badRequest(WRITE_FAILED);
      }
      return { auditionDeleted: result.auditionDeleted };
    },
  );

  // AI thematic analysis of one testimony (super admin only — the old UI
  // gated this to super admins; the server now enforces it too).
  app.post<{ Params: { id: string } }>(
    "/:id/analyze",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await superAdminActor(req, reply);
      if (!actor) return reply;
      if (!isUuid(req.params.id)) return reply.notFound(NOT_FOUND);
      try {
        const result = await analyzeTestimony(adminClient, req.params.id);
        if (result.kind === "fetchFailed") {
          req.log.error({ err: result.message }, "testimony not read");
          return reply.internalServerError(READ_FAILED);
        }
        if (result.kind === "notFound") return reply.notFound(NOT_FOUND);
        if (result.kind === "updateFailed") {
          req.log.error({ err: result.message }, "themes not stored");
          return reply.internalServerError(WRITE_FAILED);
        }
        return { topics: result.topics };
      } catch (e) {
        if (e instanceof AnalysisDisabledError) {
          return reply.code(503).send({ error: e.message });
        }
        if (e instanceof AnalysisError) {
          return reply.code(e.statusCode).send({ error: e.message });
        }
        throw e;
      }
    },
  );
}
