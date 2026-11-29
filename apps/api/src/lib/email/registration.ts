import { cleanLine } from "@ac/shared";
import { config } from "../../config";
import { esc, FROM, REPLY_TO, resendPost, wrapBrandedEmail } from "./resend";

// The emails of a registration decision. Their address and the name they
// greet are the database's (the account the decision acted on), never what a
// request sent.

/** The longest name an email greets: what the registrations list shows. */
const NAME_MAX = 80;

/** The name as a greeting shows it: one line, at most NAME_MAX characters. */
export function greetingName(name: string): string {
  return [...cleanLine(name)].slice(0, NAME_MAX).join("");
}

const button = (
  href: string,
  label: string,
) => `              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding: 12px 0 28px 0;">
                    <a href="${esc(href)}"
                       style="display: inline-block; background-color: #7a29cc; color: #ffffff; text-decoration: none; padding: 14px 36px; border-radius: 6px; font-size: 16px; font-weight: 600; letter-spacing: 0.5px;">
                      ${esc(label)}
                    </a>
                  </td>
                </tr>
              </table>`;

const paragraph = (text: string, size = 16, color = "#1a1f28") =>
  `              <p style="margin: 0 0 16px 0; font-size: ${size}px; color: ${color};">${esc(text)}</p>`;

const greeting = (
  name: string,
) => `              <h2 style="margin: 0 0 20px 0; font-size: 22px; font-weight: 600; color: #1a1f28;">
                Bonjour ${esc(name)},
              </h2>`;

async function send(to: string, subject: string, html: string, text: string): Promise<void> {
  const res = await resendPost("/emails", {
    from: FROM,
    reply_to: REPLY_TO,
    to: [to],
    subject,
    html: wrapBrandedEmail(esc(subject), html),
    text: `${text}\n\n— Auditions Citoyennes`,
  });
  if (!res.ok) throw new Error(`Resend: ${res.status} ${await res.text()}`);
}

/**
 * Registration approved. With `passwordLink` (an account that signs in with a
 * password): the link that lets its owner choose the password, the one the
 * account had being replaced at approval, which ended its sessions. Without
 * it: where to sign in, with Google when `withGoogle` (one of the account's
 * sign-in providers).
 */
export async function sendApprovalEmail(
  email: string,
  displayName: string,
  passwordLink: string | null,
  withGoogle: boolean,
): Promise<void> {
  const name = greetingName(displayName) || email;
  const signIn = `${config.PUBLIC_APP_URL}/auth`;
  if (passwordLink) {
    const subject = "Votre compte est validé : choisissez votre mot de passe";
    const intro =
      "Votre inscription a été acceptée. Pour accéder à l'espace d'administration, choisissez votre mot de passe avec ce lien :";
    const after =
      "Vos sessions ouvertes jusqu'ici ont été fermées : vous vous connecterez ensuite avec ce nouveau mot de passe.";
    const expiry = `Ce lien ne sert qu'une fois et expire au bout d'une heure. S'il a expiré, demandez-en un nouveau avec « Mot de passe oublié » sur la page de connexion : ${signIn}`;
    await send(
      email,
      subject,
      [
        greeting(name),
        paragraph(intro),
        button(passwordLink, "Choisir mon mot de passe"),
        paragraph(after),
        paragraph(expiry, 14, "#737a82"),
      ].join("\n"),
      [`Bonjour ${name},`, "", intro, passwordLink, "", after, "", expiry].join("\n"),
    );
    return;
  }
  const subject = "Votre compte est validé";
  const intro = `Votre inscription a été acceptée. Connectez-vous${withGoogle ? " avec Google" : ""} pour accéder à l'espace d'administration :`;
  await send(
    email,
    subject,
    [greeting(name), paragraph(intro), button(signIn, "Accéder à l'administration")].join("\n"),
    [`Bonjour ${name},`, "", intro, signIn].join("\n"),
  );
}

/** Registration declined (sent once the account is deleted). */
export async function sendDeclineEmail(email: string, displayName: string): Promise<void> {
  const name = greetingName(displayName) || email;
  const line = "Votre demande d'inscription n'a pas été retenue.";
  await send(
    email,
    "Inscription non retenue",
    [greeting(name), paragraph(line)].join("\n"),
    [`Bonjour ${name},`, "", line].join("\n"),
  );
}
