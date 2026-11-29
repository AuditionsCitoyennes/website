import { finished } from "node:stream";
import type { FastifyInstance, FastifyReply } from "fastify";
import { onlineTestimonySchema } from "@ac/shared";
import { rateLimitFactor } from "../../config";
import { adminClient } from "../../lib/supabase";
import { allowHit, clientKey } from "../../lib/rateLimit";
import { visitorIp } from "../../lib/visitor";
import { available, HOUR, RELEASE_EVERY_MS, releaseUnsent, submitOnlineTestimony } from "./service";

// "Témoigner": a visitor — nobody signed in — sends a testimony from the site
// (the rules are in service.ts). Nothing public changes here, so the public
// caches are NOT invalidated.

const TOO_MANY = "Trop de tentatives. Réessayez un peu plus tard.";
const SATURATED = "Le dépôt de témoignages est momentanément saturé. Réessayez plus tard.";

function refused(reply: FastifyReply, message: string, retryAfterSeconds: number | null) {
  if (retryAfterSeconds !== null) reply.header("Retry-After", String(retryAfterSeconds));
  return reply.tooManyRequests(message);
}

export default async function onlineTestimonyRoutes(app: FastifyInstance) {
  if (available) {
    // Testimonies whose verification email never left go after 30 minutes,
    // with their per-address rows, also those of an earlier process.
    const timer = setInterval(() => void releaseUnsent(adminClient, app.log), RELEASE_EVERY_MS);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
  }

  app.post("/", { bodyLimit: 32 * 1024 }, async (req, reply) => {
    // Refused before anything is parsed or written when the service role or
    // the emails are missing (in development without an email key, the link
    // is handed back instead, so the form can be tried end to end).
    if (!available) {
      return reply.serviceUnavailable(
        "Le dépôt de témoignages en ligne n'est pas disponible pour le moment.",
      );
    }

    const parsed = onlineTestimonySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.badRequest(parsed.error.issues[0]?.message ?? "Formulaire invalide");
    }

    // A first line in memory, for well-formed forms: a few tries an hour per
    // visitor (the database counts its own limits, which a restart keeps).
    const ip = visitorIp(req);
    if (!allowHit(`ip:${clientKey(ip)}`, 5 * rateLimitFactor, HOUR)) {
      return reply.tooManyRequests(TOO_MANY);
    }

    const result = await submitOnlineTestimony(adminClient, req.log, parsed.data, ip);
    switch (result.kind) {
      case "robot":
        return reply.code(201).send({ ok: true });
      case "placeRejected":
        return reply.code(result.status).send({ message: result.message });
      case "limited":
        return refused(reply, TOO_MANY, result.retryAfterSeconds);
      case "saturated":
        return refused(reply, SATURATED, result.retryAfterSeconds);
      case "notSaved":
        return reply.internalServerError("Votre témoignage n'a pas pu être enregistré.");
      case "accepted": {
        // The same answer for a first testimony and a repeat of the week; the
        // emails leave once it is sent (or the visitor left).
        const { townHall, title, devVerificationUrl, followUp } = result;
        finished(reply.raw, () => {
          followUp().catch((err: unknown) =>
            req.log.error({ err }, "online testimony: follow-up failed"),
          );
        });
        return reply
          .code(201)
          .send(
            devVerificationUrl
              ? { ok: true, townHall, title, devVerificationUrl }
              : { ok: true, townHall, title },
          );
      }
    }
  });
}
