import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ONLINE_TESTIMONY_MAX, storedLine, storedText, TESTIMONY_CONTENT_MAX } from "@ac/shared";
import { adminClient } from "../../lib/supabase";
import { hasServiceRole } from "../../config";
import { decideTestimony, fetchTestimonyByToken, type EditedField } from "./service";

// Public testimony verification by emailed token. No authentication — the
// token IS the credential. Sends no emails.

const NOT_FOUND = "Témoignage introuvable ou déjà traité";
const EXPIRED =
  "Ce lien de vérification a expiré. Le délai de 14 jours pour valider votre témoignage est dépassé.";
const DELETE_EXPIRED =
  "Le délai de 14 jours pour supprimer ce témoignage avec ce lien est dépassé.";
const ALREADY_PROCESSED = "Ce témoignage a déjà été traité.";
const UNAVAILABLE = "La vérification des témoignages est momentanément indisponible.";

// Reject malformed tokens before they reach Postgres (a non-UUID compared to
// the uuid column would surface as a raw 500).
const tokenSchema = z.string().uuid();

// The text policy of every write path (packages/shared/src/text.ts): a text
// the database cannot hold is refused, the rest cleaned before it is
// measured. The characters of a name or an information line are judged in
// the service, and only when they change: a stored one stays valid.
const actionSchema = z.object({
  action: z.enum(["verify", "reject"]),
  edits: z
    .object({
      person_name: storedLine().min(1, "Le nom est requis").max(200, "Le nom est trop long"),
      person_info: storedLine().max(500, "Les informations sont trop longues").nullable(),
      // A ceiling for every testimony (anyone sending one from the site now
      // holds such a link); online ones get the form's own, tighter limits in
      // the service.
      content: storedText()
        .min(1, "Le témoignage est requis")
        .max(TESTIMONY_CONTENT_MAX, "Le témoignage est trop long"),
    })
    .optional(),
});

const TOO_LONG = {
  person_name: "Le nom est trop long",
  person_info: "Les informations sont trop longues",
  content: `Le témoignage est trop long (${ONLINE_TESTIMONY_MAX} caractères au plus)`,
} as const;

const FIELD_NAMES: Record<EditedField, string> = {
  person_name: "le nom",
  person_info: "les informations",
  content: "le témoignage",
};

/** What a witness is told when the text sent is not the text that would be published. */
function textChangedMessage(fields: EditedField[]): string {
  const names = fields.map((f) => FIELD_NAMES[f]);
  const list =
    names.length > 1 ? `${names.slice(0, -1).join(", ")} et ${names[names.length - 1]}` : names[0];
  return `Le texte à valider n'est pas celui qui serait publié (${list}). Rechargez la page, relisez votre témoignage puis validez-le.`;
}

export default async function verifyRoutes(app: FastifyInstance) {
  // The link's times are the server's: without the service key nothing here
  // can be read, and the routes say so rather than answer something else.
  app.addHook("preHandler", async (_req, reply) => {
    if (!hasServiceRole) return reply.code(503).send({ error: UNAVAILABLE });
  });

  // Look up the testimony behind a verification token, with what its link may still do.
  app.get<{ Params: { token: string } }>("/:token", async (req, reply) => {
    if (!tokenSchema.safeParse(req.params.token).success) return reply.notFound(NOT_FOUND);
    const result = await fetchTestimonyByToken(adminClient, req.params.token);
    if (result.kind === "fetchFailed") return reply.internalServerError(result.message);
    if (result.kind === "notFound") return reply.notFound(NOT_FOUND);
    return result.testimony;
  });

  // Apply the citizen's decision: verify (with optional edits) or reject.
  app.post<{ Params: { token: string } }>(
    "/:token",
    { bodyLimit: 64 * 1024 },
    async (req, reply) => {
      if (!tokenSchema.safeParse(req.params.token).success) return reply.notFound(NOT_FOUND);
      const parsed = actionSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.badRequest(parsed.error.issues[0]?.message ?? "Requête invalide");
      }
      const { action, edits } = parsed.data;

      const result = await decideTestimony(adminClient, req.log, req.params.token, {
        action,
        edits,
      });
      switch (result.kind) {
        case "fetchFailed":
        case "dbError":
          return reply.internalServerError(result.message);
        case "notFound":
          return reply.notFound(NOT_FOUND);
        case "alreadyProcessed":
          return reply.code(409).send({
            error: `Ce témoignage a déjà été ${result.status === "verified" ? "validé" : "traité"}.`,
          });
        case "expired":
          return reply.code(410).send({ error: EXPIRED });
        case "deleteExpired":
          return reply.code(410).send({ error: DELETE_EXPIRED });
        case "editsTooLong":
          return reply.badRequest(TOO_LONG[result.field]);
        case "refused":
          return reply.badRequest(result.message);
        case "textChanged":
          return reply.code(409).send({ error: textChangedMessage(result.fields) });
        case "raced":
          return reply.code(409).send({ error: ALREADY_PROCESSED });
        case "rejected":
          return { status: "rejected" };
        case "verified":
          return { status: "verified", edited: Boolean(edits) };
      }
    },
  );
}
