// The old site's « Accepter » / « Refuser » of a pending registration (its
// admin page posts { action, userId, email, username, accessToken } and reads
// { success, action } or { error }). The caller must be a super admin. The
// request is trusted for the action and the account's id only: the address
// and the name come from the database, and the decision follows the API's
// order (apps/api/src/modules/admin/routes.ts) through approve_registration:
//   approve: the account must be a registration (address confirmed, no role,
//     no identity whose provider did not vouch for the address); a password
//     it has is replaced; the role is given and its sessions ended; the
//     journal; an email with a link to choose its password on the old site's
//     /reset-password (a Google account: where to sign in);
//   decline: never the caller's own account nor an account holding a role;
//     the account is deleted, then the journal and the email.
// Any other state answers 409 and sends nothing; without approve_registration
// in the database the function answers 503.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { Resend } from "npm:resend@2.0.0";

// The old site, where the emails lead.
const PUBLIC_SITE_URL = (Deno.env.get("PUBLIC_SITE_URL") ?? "https://auditionscitoyennes.com").replace(
  /\/+$/,
  "",
);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The longest name an email greets.
const NAME_MAX = 80;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

type Outcome =
  | "approved"
  | "approvable"
  | "not_found"
  | "not_confirmed"
  | "not_pending"
  | "unverified_identity";

interface Registration {
  outcome: Outcome;
  email: string | null;
  username: string | null;
  has_password: boolean | null;
  sessions_ended: boolean;
}

const NOT_DECIDABLE: Record<string, string> = {
  not_found: "Ce compte n'existe plus.",
  not_confirmed: "Ce compte n'a pas confirmé son adresse email.",
  not_pending: "Ce compte a déjà un rôle : ce n'est pas une inscription en attente.",
  unverified_identity:
    "Un moyen de connexion de ce compte n'a pas vérifié son adresse email : l'inscription ne peut pas être acceptée.",
};

const notDecidable = (outcome: Outcome) =>
  json({ error: NOT_DECIDABLE[outcome] ?? NOT_DECIDABLE.not_found }, 409);

/** Thrown when the database does not have approve_registration yet. */
class NotMigrated extends Error {}

/** Decisions under way, by account: one at a time on an account in this worker. */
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

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The name as a greeting shows it: one line, at most NAME_MAX characters. */
function greetingName(name: string | null, email: string): string {
  const line = (name ?? "")
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...line].slice(0, NAME_MAX).join("") || email;
}

function page(title: string, inner: string): string {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f5f5f7; font-family: 'Source Sans 3', 'Segoe UI', Roboto, Arial, sans-serif; line-height: 1.6; color: #1a1f28;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: #f5f5f7; padding: 40px 20px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width: 600px; width: 100%;">
          <tr>
            <td style="background: linear-gradient(135deg, #7a29cc 0%, #9f4de6 100%); padding: 36px 24px; text-align: center; border-radius: 8px 8px 0 0;">
              <h1 style="margin: 0; font-family: 'Bebas Neue', 'Arial Black', Arial, sans-serif; font-size: 32px; font-weight: 400; letter-spacing: 3px; text-transform: uppercase; color: #ffffff;">
                Auditions Citoyennes
              </h1>
            </td>
          </tr>
          <tr>
            <td style="background-color: #ffffff; padding: 40px 32px; border-left: 1px solid #e6e6e6; border-right: 1px solid #e6e6e6;">
${inner}
            </td>
          </tr>
          <tr>
            <td style="background-color: #f5f5f7; padding: 24px 32px; border-top: 1px solid #e6e6e6; border-left: 1px solid #e6e6e6; border-right: 1px solid #e6e6e6; border-bottom: 1px solid #e6e6e6; border-radius: 0 0 8px 8px;">
              <p style="margin: 0; font-size: 12px; color: #737a82; text-align: center;">
                Cet email a été envoyé par <a href="https://auditionscitoyennes.com" style="color: #7a29cc; text-decoration: none;">Auditions Citoyennes</a>.<br>
                Il s'agit d'un message automatique, merci de ne pas y répondre.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

const greeting = (name: string) => `              <h2 style="margin: 0 0 20px 0; font-size: 22px; font-weight: 600; color: #1a1f28;">
                Bonjour ${escapeHtml(name)},
              </h2>`;

const paragraph = (text: string, size = 16, color = "#1a1f28") =>
  `              <p style="margin: 0 0 16px 0; font-size: ${size}px; color: ${color};">${escapeHtml(text)}</p>`;

const button = (href: string, label: string) => `              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding: 12px 0 28px 0;">
                    <a href="${escapeHtml(href)}"
                       style="display: inline-block; background-color: #7a29cc; color: #ffffff; text-decoration: none; padding: 14px 36px; border-radius: 6px; font-size: 16px; font-weight: 600; letter-spacing: 0.5px;">
                      ${escapeHtml(label)}
                    </a>
                  </td>
                </tr>
              </table>`;

interface Email {
  subject: string;
  html: string;
  text: string;
}

/** The approval email: with `passwordLink`, the link to choose the password. */
function approvalEmail(name: string, passwordLink: string | null): Email {
  const signIn = `${PUBLIC_SITE_URL}/auth`;
  if (passwordLink) {
    const subject = "Votre compte est validé : choisissez votre mot de passe";
    const intro =
      "Votre inscription a été acceptée. Pour accéder à l'espace d'administration, choisissez votre mot de passe avec ce lien :";
    const after =
      "Vos sessions ouvertes jusqu'ici ont été fermées : vous vous connecterez ensuite avec ce nouveau mot de passe.";
    const expiry = `Ce lien ne sert qu'une fois et expire au bout d'une heure. S'il a expiré, demandez-en un nouveau avec « Mot de passe oublié » sur la page de connexion : ${signIn}`;
    return {
      subject,
      html: page(
        subject,
        [
          greeting(name),
          paragraph(intro),
          button(passwordLink, "Choisir mon mot de passe"),
          paragraph(after),
          paragraph(expiry, 14, "#737a82"),
        ].join("\n"),
      ),
      text: [`Bonjour ${name},`, "", intro, passwordLink, "", after, "", expiry, "", "— Auditions Citoyennes"].join(
        "\n",
      ),
    };
  }
  const subject = "Votre compte est validé";
  const intro =
    "Votre inscription a été acceptée. Connectez-vous avec Google pour accéder à l'espace d'administration :";
  return {
    subject,
    html: page(subject, [greeting(name), paragraph(intro), button(signIn, "Accéder à l'administration")].join("\n")),
    text: [`Bonjour ${name},`, "", intro, signIn, "", "— Auditions Citoyennes"].join("\n"),
  };
}

function declineEmail(name: string): Email {
  const subject = "Inscription non retenue";
  const line = "Votre demande d'inscription n'a pas été retenue.";
  return {
    subject,
    html: page(subject, [greeting(name), paragraph(line)].join("\n")),
    text: [`Bonjour ${name},`, "", line, "", "— Auditions Citoyennes"].join("\n"),
  };
}

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    let body: { action?: unknown; userId?: unknown; accessToken?: unknown };
    try {
      body = await req.json();
    } catch {
      return json({ error: "Requête invalide" }, 400);
    }
    const { action, userId, accessToken } = body ?? {};
    if (
      (action !== "approve" && action !== "decline") ||
      typeof userId !== "string" ||
      !UUID.test(userId) ||
      typeof accessToken !== "string" ||
      accessToken === ""
    ) {
      return json({ error: "Requête invalide" }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const callerClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: isSuperAdmin, error: roleError } = await callerClient.rpc("is_super_admin");
    if (roleError || isSuperAdmin !== true) {
      return json({ error: "Accès non autorisé" }, 403);
    }

    const adminClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: caller } = await adminClient.auth.getUser(accessToken);
    const callerId = caller?.user?.id;
    if (!callerId) {
      return json({ error: "Accès non autorisé" }, 403);
    }

    const registration = async (dryRun: boolean): Promise<Registration> => {
      const { data, error } = await adminClient.rpc("approve_registration", {
        p_user_id: userId,
        p_dry_run: dryRun,
      });
      // PGRST202: PostgREST knows no such function.
      if (error?.code === "PGRST202" || error?.code === "42883") throw new NotMigrated();
      if (error) throw new Error(`approve_registration: ${error.message}`);
      return data as Registration;
    };
    const replacePassword = async () => {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const random = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      // One character of each class a password policy may require, then 32 random bytes.
      const { error } = await adminClient.auth.admin.updateUserById(userId, { password: `Aa1-${random}` });
      if (error) throw new Error(`password replacement: ${error.message}`);
    };
    const journal = async (name: string, account: Registration) => {
      const { error } = await adminClient.rpc("insert_audit_log", {
        p_user_id: callerId,
        p_action: name,
        p_target_type: "user",
        p_target_id: userId,
        p_metadata: { target_email: account.email, target_username: account.username },
      });
      if (error) console.error("audit log write failed:", error.message);
    };
    const send = async (to: string, email: Email) => {
      try {
        const resend = new Resend(Deno.env.get("RESEND_API_KEY"));
        const { error } = await resend.emails.send({
          from: "Auditions Citoyennes <noreply@auditionscitoyennes.com>",
          reply_to: "noreply@auditionscitoyennes.com",
          to: [to],
          subject: email.subject,
          html: email.html,
          text: email.text,
        });
        if (error) console.error("registration email not sent:", error.message ?? error);
      } catch (e) {
        console.error("registration email not sent:", e instanceof Error ? e.message : String(e));
      }
    };

    const approve = async (): Promise<Response> => {
      const check = await registration(true);
      if (check.outcome !== "approvable") return notDecidable(check.outcome);
      if (check.has_password) await replacePassword();
      const done = await registration(false);
      if (done.outcome !== "approved") return notDecidable(done.outcome);
      // A password set between the two reads: replaced too (no session survived the approval).
      if (done.has_password && !check.has_password) await replacePassword();
      const address = done.email as string;
      await journal("registration_approved", done);

      let link: string | null = null;
      if (done.has_password) {
        const { data, error } = await adminClient.auth.admin.generateLink({
          type: "recovery",
          email: address,
          options: { redirectTo: `${PUBLIC_SITE_URL}/reset-password` },
        });
        if (error || !data?.properties?.action_link) {
          console.error("recovery link not made:", error?.message ?? "no link");
          return json({ success: true, action: "approved" });
        }
        link = data.properties.action_link;
      }
      await send(address, approvalEmail(greetingName(done.username, address), link));
      return json({ success: true, action: "approved" });
    };

    const decline = async (): Promise<Response> => {
      if (userId === callerId) {
        return json({ error: "Vous ne pouvez pas refuser votre propre compte." }, 409);
      }
      const check = await registration(true);
      if (check.outcome !== "approvable" && check.outcome !== "unverified_identity") {
        return notDecidable(check.outcome);
      }
      const { error: deleteError } = await adminClient.auth.admin.deleteUser(userId);
      if (deleteError?.status === 404) return notDecidable("not_found");
      if (deleteError) throw new Error(`account deletion: ${deleteError.message}`);
      const address = check.email as string;
      await journal("registration_declined", check);
      await send(address, declineEmail(greetingName(check.username, address)));
      return json({ success: true, action: "declined" });
    };

    return await oneDecisionAt(userId, () => (action === "approve" ? approve() : decline()));
  } catch (error) {
    if (error instanceof NotMigrated) {
      console.error("handle-registration: approve_registration is missing from the database");
      return json({ error: "Les décisions d'inscription sont indisponibles pour le moment." }, 503);
    }
    console.error("Error in handle-registration function:", error instanceof Error ? error.message : String(error));
    return json({ error: "La décision n'a pas pu être enregistrée. Réessayez dans un instant." }, 500);
  }
};

serve(handler);
