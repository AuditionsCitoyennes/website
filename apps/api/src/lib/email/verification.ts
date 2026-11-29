import { createHash } from "node:crypto";
import { cleanLine } from "@ac/shared";
import { config, hasEmail, rateLimitFactor } from "../../config";
import {
  EmailRejectedError,
  EmailRetryableError,
  EmailsDisabledError,
  esc,
  FROM,
  REPLY_TO,
  resendPost,
  wrapBrandedEmail,
} from "./resend";

export interface VerificationRecipient {
  email: string;
  personName: string;
  verificationToken: string;
}

export interface SendReport {
  success: boolean;
  sent: number;
  failed: number;
  /** One per recipient, in the order of the recipients: results[i] answers recipients[i]. */
  results: { email: string; success: boolean; error?: string }[];
}

/** Every verification email's subject: nothing anyone typed goes into it. */
export const VERIFICATION_SUBJECT = "Validez votre témoignage – Auditions Citoyennes";

// ---- What a typed text may show of itself in an email -------------------------

/** A web address written with its scheme or its « www. ». */
const WEB_ADDRESS = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/giu;

/**
 * A dot a letter follows, as between a host's name and its top-level domain
 * (« site.fr », « пример.рф », « site。com »), and as in « J.Dupont » or
 * « bd.Gambetta ». A space after it leaves no host for a mail client to turn
 * into a link, and the name or the place reads the same.
 */
const DOT_BEFORE_LETTER = /[.\u3002\uFF0E\uFF61](?=\p{L})/gu;

/** The longest name an email shows. */
const NAME_MAX = 80;

/**
 * A text someone typed (a witness's name, an audition's place), as an email
 * shows it: on one line, without web addresses (the email's only links are
 * its own: an address with a scheme or « www. » is left out, a bare host
 * written with a space after its dots), at most `max` characters. Sent from
 * the site's domain, it must not read as the site's own words or carry a
 * link of someone else's.
 */
export function emailLine(text: string, max: number): string {
  const line = cleanLine(text)
    .replace(WEB_ADDRESS, " ")
    .replace(DOT_BEFORE_LETTER, ". ")
    .replace(/\s+/g, " ")
    .trim();
  const characters = [...line];
  return characters.length > max
    ? `${characters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : line;
}

/** What the provider's refusal says, without its free text (which may repeat the address). */
async function refusal(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  let name: unknown;
  try {
    name = (JSON.parse(body) as { name?: unknown }).name;
  } catch {
    name = undefined;
  }
  return typeof name === "string" && /^[a-z_]{1,64}$/.test(name)
    ? `Resend ${res.status} ${name}`
    : `Resend ${res.status}`;
}

// ---- The in-person testimony's email -------------------------------------------

const VALIDATE_TEXT =
  "Il est publié sur le site avec l'audition, ou le sera dès sa mise en ligne, sans la mention « Vérifié » tant que vous ne l'avez pas validé. Relisez-le, corrigez-le si besoin et validez-le : ce lien permet de le valider pendant 14 jours.";
const DELETE_TEXT =
  "Vous n'avez pas participé à cette audition, ou vous ne souhaitez pas que ce témoignage soit publié ? Supprimez-le avec le même lien : c'est possible à tout moment avant sa validation, puis pendant 14 jours après. Sans réponse de votre part, il reste avec l'audition, sans la mention « Vérifié ».";

/**
 * The HTML a witness receives: the shared chrome around this body. Its
 * arguments are as the email shows them (emailLine), not yet escaped.
 * Exported for its test.
 */
export function buildVerificationHtml(
  personName: string,
  auditionLocation: string,
  auditionDate: string,
  verificationUrl: string,
): string {
  const named = personName
    ? `<br>
                      Nom indiqué : ${esc(personName)}`
    : "";
  const body = `              <h2 style="margin: 0 0 20px 0; font-family: 'Source Sans 3', 'Segoe UI', Roboto, Arial, sans-serif; font-size: 22px; font-weight: 600; color: #1a1f28;">
                Bonjour,
              </h2>
              <p style="margin: 0 0 16px 0; font-size: 16px; color: #1a1f28;">
                Un témoignage a été enregistré avec votre adresse email lors d'une audition citoyenne :
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 24px 0;">
                <tr>
                  <td style="background-color: #f4ebff; border-left: 4px solid #7a29cc; padding: 16px 20px; border-radius: 0 6px 6px 0;">
                    <p style="margin: 0; font-size: 15px; color: #6b00cc;">
                      <strong>${esc(auditionLocation)}</strong> &mdash; ${esc(auditionDate)}${named}
                    </p>
                  </td>
                </tr>
              </table>
              <p style="margin: 0 0 28px 0; font-size: 16px; color: #1a1f28;">
                ${VALIDATE_TEXT}
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding: 0 0 28px 0;">
                    <a href="${verificationUrl}"
                       style="display: inline-block; background-color: #7a29cc; color: #ffffff; text-decoration: none; padding: 14px 36px; border-radius: 6px; font-family: 'Source Sans 3', 'Segoe UI', Roboto, Arial, sans-serif; font-size: 16px; font-weight: 600; letter-spacing: 0.5px;">
                      Vérifier mon témoignage
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0 0 8px 0; font-size: 14px; color: #737a82;">
                ${DELETE_TEXT}
              </p>
              <p style="margin: 0; font-size: 13px; color: #737a82;">
                Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br>
                <a href="${verificationUrl}" style="color: #7a29cc; word-break: break-all;">${verificationUrl}</a>
              </p>`;
  return wrapBrandedEmail("Validez votre témoignage", body);
}

/** The same, as text. Exported for its test. */
export function buildVerificationText(
  personName: string,
  auditionLocation: string,
  auditionDate: string,
  verificationUrl: string,
): string {
  return [
    "Bonjour,",
    "",
    `Un témoignage a été enregistré avec votre adresse email lors de l'audition citoyenne à ${auditionLocation} le ${auditionDate}.`,
    ...(personName ? [`Nom indiqué : ${personName}`] : []),
    "",
    VALIDATE_TEXT,
    verificationUrl,
    "",
    DELETE_TEXT,
    "",
    "— Auditions Citoyennes",
    "https://auditionscitoyennes.com",
  ].join("\n");
}

// ---- Senders ----------------------------------------------------------------

/** The verification emails admins' actions may send in 24 hours, in this process. */
export const DAILY_ALLOWANCE = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What is told of an email the allowance kept back. */
export const ALLOWANCE_REACHED =
  "Limite d'envoi du jour atteinte : l'email de validation n'est pas parti.";

/** When each email of the last 24 hours counted against the allowance, oldest first. */
const spent: number[] = [];

/** Up to `wanted` emails of the allowance, now: how many were granted. */
function takeAllowance(wanted: number, now = Date.now()): number {
  while (spent.length > 0 && now - spent[0] >= DAY_MS) spent.shift();
  const granted = Math.max(0, Math.min(wanted, DAILY_ALLOWANCE * rateLimitFactor - spent.length));
  for (let i = 0; i < granted; i++) spent.push(now);
  return granted;
}

/** Emails taken from the allowance that did not leave: counted no more. */
function giveBack(count: number): void {
  spent.splice(spent.length - count, count);
}

/**
 * Batch-send testimony verification emails (chunks of 100 via Resend's batch
 * API), within the allowance of the day. Returns a per-recipient report,
 * results[i] answering recipients[i]: an email the allowance kept back or the
 * provider refused is not sent. Throws EmailsDisabledError when emails cannot
 * go out (no Resend key in live or redirect mode).
 */
export async function sendVerificationEmails(
  recipients: VerificationRecipient[],
  auditionLocation: string,
  auditionDate: string,
): Promise<SendReport> {
  if (!hasEmail) throw new EmailsDisabledError();
  const results: SendReport["results"] = [];
  const location = emailLine(auditionLocation, 300);

  for (let i = 0; i < recipients.length; i += 100) {
    const chunk = recipients.slice(i, i + 100);
    const granted = takeAllowance(chunk.length);
    const sending = chunk.slice(0, granted);
    const emails = sending.map((r) => {
      const verificationUrl = `${config.PUBLIC_APP_URL}/verifier/${r.verificationToken}`;
      const name = emailLine(r.personName, NAME_MAX);
      return {
        from: FROM,
        reply_to: REPLY_TO,
        to: [r.email],
        subject: VERIFICATION_SUBJECT,
        text: buildVerificationText(name, location, auditionDate, verificationUrl),
        html: buildVerificationHtml(name, location, auditionDate, verificationUrl),
      };
    });

    if (emails.length > 0) {
      let error: string | null = null;
      try {
        const res = await resendPost("/emails/batch", emails);
        if (!res.ok) error = await refusal(res);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (error !== null) giveBack(sending.length);
      for (const r of sending) {
        results.push(
          error === null
            ? { email: r.email, success: true }
            : { email: r.email, success: false, error },
        );
      }
    }
    for (const r of chunk.slice(granted)) {
      results.push({ email: r.email, success: false, error: ALLOWANCE_REACHED });
    }
  }

  const sent = results.filter((r) => r.success).length;
  const failed = results.length - sent;
  return { success: failed === 0, sent, failed, results };
}

/**
 * A visitor's online testimony: the link that publishes it. Nothing the
 * visitor typed goes into the subject (anyone can type anything into a public
 * form, and this is sent from our domain); only the town hall's name, which
 * the server resolved itself, is in the body.
 */
export async function sendOnlineVerificationEmail(
  email: string,
  verificationToken: string,
  townHall: string,
  auditionTitle: string,
): Promise<void> {
  const verificationUrl = `${config.PUBLIC_APP_URL}/verifier/${verificationToken}`;
  const body = `              <h2 style="margin: 0 0 20px 0; font-size: 22px; font-weight: 600; color: #1a1f28;">
                Merci pour votre témoignage
              </h2>
              <p style="margin: 0 0 16px 0; font-size: 16px; color: #1a1f28;">
                Votre témoignage a bien été reçu. Il rejoindra l'« ${esc(auditionTitle)} » de la ${esc(townHall)}.
              </p>
              <p style="margin: 0 0 24px 0; font-size: 16px; color: #1a1f28;">
                Il ne sera publié qu'une fois que vous l'aurez validé. Vous pourrez le relire, et le corriger si besoin :
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding: 8px 0 28px 0;">
                    <a href="${verificationUrl}" style="display: inline-block; background-color: #7a29cc; color: #ffffff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-size: 16px; font-weight: 600;">
                      Valider mon témoignage
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0 0 12px 0; font-size: 14px; color: #737a82;">
                Ce lien permet de le valider pendant 14 jours. Votre adresse email n'est jamais publiée.
              </p>
              <p style="margin: 0; font-size: 14px; color: #737a82;">
                Vous n'êtes pas à l'origine de ce message ? Ignorez-le : rien ne sera publié. Le même lien permet aussi de supprimer ce témoignage, avant sa validation ou pendant les 14 jours qui la suivent.
              </p>`;
  const text = [
    "Merci pour votre témoignage",
    "",
    `Votre témoignage a bien été reçu. Il rejoindra l'« ${auditionTitle} » de la ${townHall}.`,
    "Il ne sera publié qu'une fois que vous l'aurez validé. Vous pourrez le relire, et le corriger si besoin :",
    "",
    verificationUrl,
    "",
    "Ce lien permet de le valider pendant 14 jours. Votre adresse email n'est jamais publiée.",
    "Vous n'êtes pas à l'origine de ce message ? Ignorez-le : rien ne sera publié. Le même lien permet aussi de supprimer ce témoignage, avant sa validation ou pendant les 14 jours qui la suivent.",
  ].join("\n");

  const post = () =>
    resendPost(
      "/emails",
      {
        from: FROM,
        reply_to: REPLY_TO,
        to: [email],
        subject: VERIFICATION_SUBJECT,
        text,
        html: wrapBrandedEmail("Validez votre témoignage", body),
      },
      // The same key on every try: an email Resend had accepted is not sent
      // twice. A digest of the token, which the email itself is the only one
      // to carry.
      createHash("sha256").update(verificationToken).digest("hex"),
    );
  // Once more, a second later, when the first try may or may not have gone
  // through (a timeout past Resend's answer, a 5xx, the network). A refusal
  // (a 4xx other than 429) is final: EmailRejectedError at once.
  try {
    await sendOnce(post);
  } catch (e) {
    if (!(e instanceof EmailRetryableError)) throw e;
    await new Promise((r) => setTimeout(r, RETRY_AFTER_MS));
    await sendOnce(post);
  }
}

const RETRY_AFTER_MS = 1000;

/** One try, its outcome typed: ok, EmailRetryableError or EmailRejectedError. */
async function sendOnce(post: () => Promise<Response>): Promise<void> {
  let res: Response;
  try {
    res = await post();
  } catch (e) {
    if (e instanceof EmailsDisabledError) throw e;
    throw new EmailRetryableError(e instanceof Error ? e.message : String(e));
  }
  if (res.ok) return;
  const reason = await refusal(res);
  if (res.status === 429 || res.status >= 500) {
    const after = Number(res.headers.get("retry-after"));
    throw new EmailRetryableError(reason, Number.isFinite(after) && after > 0 ? after : null);
  }
  throw new EmailRejectedError(reason, res.status);
}
