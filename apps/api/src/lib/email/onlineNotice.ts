import {
  EmailRejectedError,
  EmailRetryableError,
  FROM,
  REPLY_TO,
  resendPost,
  wrapBrandedEmail,
} from "./resend";

// The online form, sent again with an address that already sent a testimony
// these 7 days: nothing new is stored, and the address itself is told once
// (the page that sent the form says the same thing whatever the address).
// Fixed words only: whoever typed the address chose everything else in the
// form, and this is sent from our domain.

const TITLE = "Un témoignage a déjà été envoyé avec cette adresse";

const PARAGRAPHS = [
  "Un témoignage vient d'être envoyé depuis le formulaire « Témoigner » du site avec cette adresse email. Un autre avait déjà été envoyé avec elle ces 7 derniers jours : nous n'en acceptons qu'un par semaine et par adresse, ce nouveau témoignage n'a donc pas été enregistré.",
  "Pour remplacer le premier, ouvrez l'email « Validez votre témoignage » reçu à son envoi : si son lien vous propose de le supprimer, faites-le, puis envoyez à nouveau votre témoignage. Sinon, vous pourrez en envoyer un nouveau 7 jours après le premier.",
  "Vous n'avez envoyé aucun témoignage ? Quelqu'un a pu saisir votre adresse par erreur. Rien n'est publié sans la validation par le lien de cet email-là, qui permet aussi de supprimer le témoignage.",
];

const HTML = `              <h2 style="margin: 0 0 20px 0; font-size: 22px; font-weight: 600; color: #1a1f28;">
                ${TITLE}
              </h2>
              <p style="margin: 0 0 16px 0; font-size: 16px; color: #1a1f28;">
                ${PARAGRAPHS[0]}
              </p>
              <p style="margin: 0 0 16px 0; font-size: 16px; color: #1a1f28;">
                ${PARAGRAPHS[1]}
              </p>
              <p style="margin: 0; font-size: 14px; color: #737a82;">
                ${PARAGRAPHS[2]}
              </p>`;

const TEXT = [TITLE, "", ...PARAGRAPHS.flatMap((p) => [p, ""])].join("\n").trimEnd();

/**
 * Tells `email` that it already sent a testimony this week. `idempotencyKey`
 * is the same on every try of one notice: one Resend accepted is not sent
 * again. Throws EmailRetryableError when it may be tried again (a timeout,
 * the network, a 429 or a 5xx), EmailRejectedError when refused for good.
 */
export async function sendOnlineNoticeEmail(email: string, idempotencyKey: string): Promise<void> {
  let res: Response;
  try {
    res = await resendPost(
      "/emails",
      {
        from: FROM,
        reply_to: REPLY_TO,
        to: [email],
        subject: "Votre témoignage n'a pas été enregistré",
        text: TEXT,
        html: wrapBrandedEmail(TITLE, HTML),
      },
      idempotencyKey,
    );
  } catch (e) {
    throw new EmailRetryableError(e instanceof Error ? e.message : String(e));
  }
  if (res.ok) return;
  const detail = await res.text().catch(() => "");
  if (res.status === 429 || res.status >= 500) {
    throw new EmailRetryableError(`Resend ${res.status}: ${detail}`);
  }
  throw new EmailRejectedError(`Resend ${res.status}: ${detail}`, res.status);
}
