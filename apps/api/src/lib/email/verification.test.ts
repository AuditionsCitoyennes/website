import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { FakeUpstreams, installUpstreams, type UpstreamCall } from "../../testing/upstreamFakes";

// What a witness receives. The in-person email, frozen byte for byte: its
// body inside the chrome every email shares (wrapBrandedEmail). Then what
// either verification email may carry of what someone typed, the key it is
// sent under, and the allowance of the admins' emails.

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: "/nonexistent",
  APP_ENV: "local",
  EMAIL_MODE: "live",
  RESEND_API_KEY: "re_test",
  PUBLIC_APP_URL: "https://site.test",
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_ANON_KEY: "anon",
  LOG_LEVEL: "fatal",
});

let email: typeof import("./verification");
const up = new FakeUpstreams();
let restore: () => void;
before(async () => {
  email = await import("./verification");
  restore = installUpstreams(up);
});
after(() => restore());
beforeEach(() => {
  up.reset();
  up.answers.resend = (call) => {
    const body = JSON.parse(call.body) as unknown;
    return Response.json(
      Array.isArray(body) ? { data: body.map(() => ({ id: "e" })) } : { id: "e" },
    );
  };
});

type Sent = { to: string[]; subject: string; text: string; html: string };
const sentIn = (call: UpstreamCall): Sent[] => [JSON.parse(call.body) as Sent | Sent[]].flat();
const sent = (): Sent[] => up.of("resend").flatMap(sentIn);

const TOKEN = "11111111-2222-4333-8444-555555555555";
const witness = (n: number, personName = "Zoé") => ({
  email: `t${n}@example.test`,
  personName,
  verificationToken: TOKEN,
});

test("the verification email is the shared chrome around its body", () => {
  const html = email.buildVerificationHtml(
    "Zoé",
    "Mairie de Lyon",
    "12 mars 2026",
    "http://localhost:5173/verifier/tok-abc-123",
  );
  assert.equal(html, EXPECTED);
});

test("a fixed subject; the name only in the body, after the greeting, on one line, without addresses", async () => {
  const name =
    "Jeanne Martin, bénévole.\r\nVoir aussi: http://exemple-site.app/page www.exemple.fr EXEMPLE.COM/x";
  const report = await email.sendVerificationEmails(
    [witness(1, name)],
    "Mairie de Lyon https://ailleurs.test",
    "12 mars 2026",
  );
  assert.equal(report.success, true);
  const [mail] = sent();
  assert.equal(mail.subject, "Validez votre témoignage – Auditions Citoyennes");
  const lines = mail.text.split("\n");
  assert.equal(lines[0], "Bonjour,");
  const named = lines.find((l) => l.startsWith("Nom indiqué : "));
  assert.equal(named, "Nom indiqué : Jeanne Martin, bénévole. Voir aussi: EXEMPLE. COM/x");
  for (const part of [mail.text, mail.html]) {
    assert.doesNotMatch(part, /exemple-site\.app|exemple\.fr|EXEMPLE\.COM|ailleurs\.test/);
    assert.match(part, /https:\/\/site\.test\/verifier\/11111111-/);
  }
  assert.match(mail.html, /<h2[^>]*>\s*Bonjour,\s*<\/h2>/);
  assert.match(mail.text, /valider pendant 14 jours/);
  assert.match(mail.text, /Sans réponse de votre part, il reste avec l'audition/);
});

test("a bare host keeps no dot a letter follows, whatever comes after it; a name or a place reads the same", async () => {
  const cases: [string, string][] = [
    ["Paul site.fr.", "Paul site. fr."],
    ["Paul site.fr,", "Paul site. fr,"],
    ["Paul (site.fr)", "Paul (site. fr)"],
    ["«site.fr»", "«site. fr»"],
    ["Paul site.fr!", "Paul site. fr!"],
    ['Paul site.fr\' et "site.fr"', 'Paul site. fr\' et "site. fr"'],
    ["Marie exemple-ville.fr. Merci", "Marie exemple-ville. fr. Merci"],
    ["voir sur exemple-site.app.", "voir sur exemple-site. app."],
    ["пример.рф и 例子.中国", "пример. рф и 例子. 中国"],
    ["site\u3002com site\uFF0Ecom site\uFF61com", "site. com site. com site. com"],
    ["J.Dupont", "J. Dupont"],
    ["Marie-Claire St.Martin", "Marie-Claire St. Martin"],
    ["Centre social A.Camus, 12 bd.Gambetta", "Centre social A. Camus, 12 bd. Gambetta"],
    ["12.5 km, 3.", "12.5 km, 3."],
  ];
  for (const [typed, shown] of cases) assert.equal(email.emailLine(typed, 80), shown, typed);

  await email.sendVerificationEmails(
    [witness(3, "Jeanne, voir aussi exemple-site.app.")],
    "Place Lazare Goujon exemple-ville.fr, Villeurbanne",
    "1 mai 2026",
  );
  const [mail] = sent();
  for (const part of [mail.text, mail.html]) {
    assert.doesNotMatch(part, /exemple-site\.app|exemple-ville\.fr/);
    assert.match(part, /Place Lazare Goujon exemple-ville\. fr, Villeurbanne/);
  }
});

test("a name is cut to 80 characters; an ordinary one is left as typed; none, no line", async () => {
  assert.equal(
    email.emailLine("Jean-Pierre O'Neil (à Lyon) J. Dupont", 80),
    "Jean-Pierre O'Neil (à Lyon) J. Dupont",
  );
  const long = email.emailLine("é".repeat(200), 80);
  assert.equal([...long].length, 80);
  assert.ok(long.endsWith("…"));
  await email.sendVerificationEmails([witness(2, "https://exemple.fr")], "Lyon", "1 mai 2026");
  const [mail] = sent();
  assert.ok(!mail.text.includes("Nom indiqué"));
  assert.ok(!mail.html.includes("Nom indiqué"));
});

test("results[i] answers recipients[i], across chunks and a refused chunk; the refusal keeps no free text", async () => {
  let calls = 0;
  up.answers.resend = (call) => {
    calls += 1;
    if (calls === 2) {
      return Response.json(
        {
          statusCode: 422,
          name: "validation_error",
          message: "Invalid `to` field: t150@example.test",
        },
        { status: 422 },
      );
    }
    return Response.json({ data: sentIn(call).map(() => ({ id: "e" })) });
  };
  const recipients = Array.from({ length: 250 }, (_, n) => witness(n));
  const report = await email.sendVerificationEmails(recipients, "Lyon", "1 mai 2026");
  assert.equal(report.results.length, 250);
  report.results.forEach((r, i) => assert.equal(r.email, recipients[i].email));
  assert.deepEqual(
    report.results.map((r) => r.success),
    recipients.map((_, i) => i < 100 || i >= 200),
  );
  assert.equal(report.results[150].error, "Resend 422 validation_error");
  assert.equal(report.sent, 150);
  assert.equal(report.failed, 100);
});

test("the online email: the same subject, a digest of the token as its key, the token in no header", async () => {
  await email.sendOnlineVerificationEmail(
    "v@example.test",
    TOKEN,
    "mairie de Bron",
    "Audition de mai",
  );
  const [call] = up.of("resend");
  assert.equal(sentIn(call)[0].subject, "Validez votre témoignage – Auditions Citoyennes");
  assert.equal(
    call.headers.get("idempotency-key"),
    createHash("sha256").update(TOKEN).digest("hex"),
  );
  for (const [, value] of call.headers) assert.ok(!value.includes(TOKEN));
});

test("the online email's refusal keeps the provider's status and reason, not its free text", async () => {
  up.answers.resend = () =>
    Response.json(
      { name: "validation_error", message: "Invalid `to` field: v@example.test" },
      { status: 422 },
    );
  await assert.rejects(
    email.sendOnlineVerificationEmail("v@example.test", TOKEN, "mairie de Bron", "Audition de mai"),
    (e: Error) => e.message === "Resend 422 validation_error",
  );
});

// Last: it spends the allowance of this process.
test("300 admins' emails in 24 hours: past them, each is reported not sent, in its place", async () => {
  // What earlier tests sent counts already (the refused chunk gave its 100
  // places back): spend the rest.
  const report = await email.sendVerificationEmails(
    Array.from({ length: 400 }, (_, n) => witness(n)),
    "Lyon",
    "1 mai 2026",
  );
  const sentBefore = 1 + 1 + 1 + 150;
  const left = email.DAILY_ALLOWANCE - sentBefore;
  assert.equal(report.sent, left);
  report.results.forEach((r, i) => {
    assert.equal(r.email, `t${i}@example.test`);
    assert.equal(r.success, i < left);
    if (i >= left) assert.equal(r.error, email.ALLOWANCE_REACHED);
  });
  assert.equal(sent().length, left);
  const again = await email.sendVerificationEmails([witness(0)], "Lyon", "1 mai 2026");
  assert.equal(again.success, false);
  assert.equal(again.results[0].error, email.ALLOWANCE_REACHED);
});

const EXPECTED = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Validez votre témoignage</title>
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
              <h2 style="margin: 0 0 20px 0; font-family: 'Source Sans 3', 'Segoe UI', Roboto, Arial, sans-serif; font-size: 22px; font-weight: 600; color: #1a1f28;">
                Bonjour,
              </h2>
              <p style="margin: 0 0 16px 0; font-size: 16px; color: #1a1f28;">
                Un témoignage a été enregistré avec votre adresse email lors d'une audition citoyenne :
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 24px 0;">
                <tr>
                  <td style="background-color: #f4ebff; border-left: 4px solid #7a29cc; padding: 16px 20px; border-radius: 0 6px 6px 0;">
                    <p style="margin: 0; font-size: 15px; color: #6b00cc;">
                      <strong>Mairie de Lyon</strong> &mdash; 12 mars 2026<br>
                      Nom indiqué : Zoé
                    </p>
                  </td>
                </tr>
              </table>
              <p style="margin: 0 0 28px 0; font-size: 16px; color: #1a1f28;">
                Il est publié sur le site avec l'audition, ou le sera dès sa mise en ligne, sans la mention « Vérifié » tant que vous ne l'avez pas validé. Relisez-le, corrigez-le si besoin et validez-le : ce lien permet de le valider pendant 14 jours.
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding: 0 0 28px 0;">
                    <a href="http://localhost:5173/verifier/tok-abc-123"
                       style="display: inline-block; background-color: #7a29cc; color: #ffffff; text-decoration: none; padding: 14px 36px; border-radius: 6px; font-family: 'Source Sans 3', 'Segoe UI', Roboto, Arial, sans-serif; font-size: 16px; font-weight: 600; letter-spacing: 0.5px;">
                      Vérifier mon témoignage
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0 0 8px 0; font-size: 14px; color: #737a82;">
                Vous n'avez pas participé à cette audition, ou vous ne souhaitez pas que ce témoignage soit publié ? Supprimez-le avec le même lien : c'est possible à tout moment avant sa validation, puis pendant 14 jours après. Sans réponse de votre part, il reste avec l'audition, sans la mention « Vérifié ».
              </p>
              <p style="margin: 0; font-size: 13px; color: #737a82;">
                Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br>
                <a href="http://localhost:5173/verifier/tok-abc-123" style="color: #7a29cc; word-break: break-all;">http://localhost:5173/verifier/tok-abc-123</a>
              </p>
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
