import type { FastifyReply, FastifyRequest } from "fastify";
import { config, rateLimitFactor } from "../config";
import { cappedFetch } from "./cappedFetch";
import { clientKey, takeHits } from "./rateLimit";
import { timedFetch } from "./timedFetch";
import { visitorIp } from "./visitor";

// The captcha of the public form (Cloudflare Turnstile), server side: with
// TURNSTILE_SECRET_KEY set, a request passes only with the token the page's
// widget obtained, sent in X-Captcha-Token and checked with Cloudflare.
// Without the key there is no captcha and every request passes.

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Turnstile's tokens are at most 2,048 characters. */
const TOKEN_MAX = 2048;
/** How long Cloudflare may take to answer. */
const VERIFY_TIMEOUT_MS = 3000;
/** Checks one visitor may ask of Cloudflare, per hour. */
const CHECKS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/** Whether requests need a captcha token. */
export const captchaRequired = config.TURNSTILE_SECRET_KEY.length > 0;

type Verdict = "passed" | "refused" | "unavailable";

const verifyFetch = cappedFetch(16 * 1024, timedFetch(undefined, { writeMs: VERIFY_TIMEOUT_MS }));

/** What Cloudflare says of a token: only a plain `success: true` passes. */
async function verify(token: string): Promise<Verdict> {
  try {
    const res = await verifyFetch(VERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: config.TURNSTILE_SECRET_KEY, response: token }),
      redirect: "error",
    });
    if (!res.ok) return "unavailable";
    const answer: unknown = await res.json();
    const { success, "error-codes": errors } = (answer ?? {}) as {
      success?: unknown;
      "error-codes"?: unknown;
    };
    if (success === true) return "passed";
    // Cloudflare's own failure is not the visitor's.
    const internal = Array.isArray(errors) && errors.includes("internal-error");
    return success === false && !internal ? "refused" : "unavailable";
  } catch {
    return "unavailable";
  }
}

const refusal = (statusCode: number, error: string, message: string, code: string) => ({
  statusCode,
  error,
  message,
  code,
});

/**
 * Lets the request through when no captcha is configured or its token
 * passes; otherwise answers it (true: answered) — 403 without a token or
 * with a refused one, 429 past the visitor's allowance of checks, 503 when
 * Cloudflare could not be asked.
 */
export async function refuseWithoutCaptcha(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (!captchaRequired) return false;
  const token = req.headers["x-captcha-token"];
  if (typeof token !== "string" || token.length === 0 || token.length > TOKEN_MAX) {
    reply
      .code(403)
      .send(
        refusal(
          403,
          "Forbidden",
          "La vérification anti-robot est requise. Rechargez la page et réessayez.",
          "captcha_required",
        ),
      );
    return true;
  }
  const waitMs = takeHits([
    {
      key: `captcha:${clientKey(visitorIp(req))}`,
      n: 1,
      max: CHECKS_PER_HOUR * rateLimitFactor,
      windowMs: HOUR_MS,
    },
  ]);
  if (waitMs > 0) {
    reply
      .code(429)
      .header("Retry-After", String(Math.ceil(waitMs / 1000)))
      .send(
        refusal(
          429,
          "Too Many Requests",
          "Trop de tentatives. Réessayez un peu plus tard.",
          "too_many_requests",
        ),
      );
    return true;
  }
  const verdict = await verify(token);
  if (verdict === "passed") return false;
  if (verdict === "refused") {
    reply
      .code(403)
      .send(
        refusal(
          403,
          "Forbidden",
          "La vérification anti-robot a échoué. Rechargez la page et réessayez.",
          "captcha_failed",
        ),
      );
    return true;
  }
  req.log.warn("captcha: the provider could not be asked");
  reply
    .code(503)
    .header("Retry-After", "30")
    .send(
      refusal(
        503,
        "Service Unavailable",
        "La vérification anti-robot est momentanément indisponible. Réessayez dans un instant.",
        "captcha_unavailable",
      ),
    );
  return true;
}
