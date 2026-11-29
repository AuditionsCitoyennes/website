import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { createAuditionSchema, PRECISE_ADDRESS_REQUIRED, updateAuditionSchema } from "@ac/shared";
import { adminClient } from "../../lib/supabase";
import { sendCached } from "../../lib/httpCache";
import { auditionCache, auditionCacheKey, PUBLIC_CACHE_TTL_MS } from "../../lib/publicCache";
import { requestedSource } from "../map/locationGroups";
import {
  adminActor,
  BAD_IDEMPOTENCY_KEY,
  idempotencyKey,
  isUuid,
  managesAudition,
  WRITE_FAILED,
  type Actor,
} from "./ownership";
import {
  auditionForRules,
  createAudition,
  deleteAudition,
  fetchAdminAuditions,
  fetchPublishedAudition,
  publicAuditionsResponse,
  publicReader,
  updateAudition,
} from "./service";

const NULL_JSON = Buffer.from("null");
const NOT_FOUND = "Audition introuvable";

export default async function auditionRoutes(app: FastifyInstance) {
  // ---- Public reads (the published auditions, their visible testimonies) ----

  // List published auditions with a count of their (visible) testimonies.
  app.get("/", async (req, reply) => {
    // Cached: same published list for every visitor, changes only on admin
    // writes (which invalidate it). Public API only: the website itself no
    // longer reads it (its analyses are built from /api/map + /api/testimonies).
    // `no-cache`: a client revalidates (304) rather than keep a copy past a write.
    // Refused past AUDITIONS_MAX (lib/guards.ts).
    return sendCached(req, reply, await publicAuditionsResponse(), "no-cache");
  });

  // ---- Admin (read and written with the service role, after ownership.ts) ----

  // Admin management list, each audition with its `area` for the place filter
  // (testing tools: ?source=geocoder, the geocoder's areas): every audition
  // for a super admin, a plain admin's own otherwise.
  app.get<{ Querystring: { source?: string } }>(
    "/admin/list",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      const result = await fetchAdminAuditions(
        adminClient,
        requestedSource(req.query),
        req.log,
        actor.isSuperAdmin ? undefined : actor.id,
      );
      if (result.kind === "dbError") {
        req.log.error({ err: result.message }, "admin list not read");
        return reply.internalServerError("La liste des auditions n'a pas pu être lue.");
      }
      return result.auditions;
    },
  );

  // One published audition with its visible testimonies (public detail page).
  app.get<{ Params: { id: string } }>("/:id", async (req, reply) => {
    const { id } = req.params;
    // A non-UUID compared to the uuid column would surface as a raw 500.
    if (!isUuid(id)) return reply.notFound(NOT_FOUND);
    // Cached per id, dropped with the other public caches on any write: this
    // was the only public read that went to Supabase on every request. A
    // failed read is not kept.
    // Kept as its JSON (null: no such published audition), sent as is.
    const res = await auditionCache.response(
      auditionCacheKey(id),
      async () => {
        const r = await fetchPublishedAudition(publicReader(), id);
        if (r.kind === "dbError") throw new Error(r.message);
        return r.kind === "notFound" ? null : r.audition;
      },
      { ttlMs: PUBLIC_CACHE_TTL_MS.auditions },
    );
    if (res.json.equals(NULL_JSON)) return reply.notFound(NOT_FOUND);
    return reply.type("application/json; charset=utf-8").send(res.json);
  });

  // Create an audition with optional inline testimonies; testimonies with an
  // email get a verification token and a batch verification email. An
  // Idempotency-Key (a UUID) gives its id: sent again, it answers 409.
  app.post("/", { preHandler: app.authenticate }, async (req, reply) => {
    const actor = await adminActor(req, reply);
    if (!actor) return reply;
    const key = idempotencyKey(req, actor.id);
    if (key === null) return reply.badRequest(BAD_IDEMPOTENCY_KEY);
    const parsed = createAuditionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
    }
    const result = await createAudition(adminClient, req.log, actor.id, parsed.data, key);
    if (result.kind === "duplicate") {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Cette audition a déjà été créée.",
        code: "already_created",
      });
    }
    if (result.kind === "dbError") {
      req.log.error({ err: result.message }, "audition not created");
      return reply.badRequest(WRITE_FAILED);
    }
    return reply.code(201).send({
      ...result.audition,
      testimonies: result.testimonies,
      emailReport: result.emailReport,
    });
  });

  /** The audition of `id` when the actor manages it; null once a 404 (or 500) is sent. */
  async function managed(actor: Actor, id: string, reply: FastifyReply, log: FastifyBaseLogger) {
    if (!isUuid(id)) {
      reply.notFound(NOT_FOUND);
      return null;
    }
    const found = await auditionForRules(adminClient, id);
    if (found.kind === "dbError") {
      log.error({ err: found.message }, "audition not read");
      reply.internalServerError("L'audition n'a pas pu être lue.");
      return null;
    }
    if (!found.audition || !managesAudition(actor, found.audition)) {
      reply.notFound(NOT_FOUND);
      return null;
    }
    return found.audition;
  }

  // Update an audition (an online one keeps its town hall and month).
  app.patch<{ Params: { id: string } }>(
    "/:id",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      const parsed = updateAuditionSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
      }
      if (!(await managed(actor, req.params.id, reply, req.log))) return reply;
      const result = await updateAudition(
        adminClient,
        req.log,
        actor.id,
        req.params.id,
        parsed.data,
      );
      if (result.kind === "needsAddress") return reply.badRequest(PRECISE_ADDRESS_REQUIRED);
      if (result.kind === "dbError") {
        req.log.error({ err: result.message }, "audition not updated");
        return reply.badRequest(WRITE_FAILED);
      }
      return { success: true };
    },
  );

  // Delete an audition and its testimonies.
  app.delete<{ Params: { id: string } }>(
    "/:id",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const actor = await adminActor(req, reply);
      if (!actor) return reply;
      if (!(await managed(actor, req.params.id, reply, req.log))) return reply;
      const result = await deleteAudition(adminClient, req.log, actor.id, req.params.id);
      if (result.kind === "dbError") {
        req.log.error({ err: result.message }, "audition not deleted");
        return reply.badRequest(WRITE_FAILED);
      }
      return reply.code(204).send();
    },
  );
}
