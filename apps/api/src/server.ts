import Fastify, { LogController, type FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { STATUS_CODES } from "node:http";
import cors from "@fastify/cors";
import compress from "@fastify/compress";
import sensible from "@fastify/sensible";
import pino from "pino";
import { config, configWarnings, emailMode, isDev, rateLimitFactor } from "./config";
import authPlugin from "./lib/auth";
import { applyBodyLimits, DEFAULT_BODY_LIMIT, guardJsonBodies } from "./lib/bodyGuard";
import { setCacheLogger } from "./lib/cache";
import { captchaRequired, refuseWithoutCaptcha } from "./lib/captcha";
import { runActing } from "./lib/email/outbox";
import { setEmailLogger } from "./lib/email/resend";
import { clientKey, takeHits } from "./lib/rateLimit";
import { fromProxy, visitorIp } from "./lib/visitor";
import writeGate from "./lib/writeGate";
import { setGeocodeLogger } from "./modules/geo/geocode";
import healthRoutes from "./modules/health/routes";
import auditionRoutes from "./modules/auditions/routes";
import testimonyRoutes from "./modules/testimonies/routes";
import mapRoutes from "./modules/map/routes";
import adminRoutes from "./modules/admin/routes";
import placeRoutes from "./modules/places/routes";
import placeReadRoutes from "./modules/places/readRoutes";
import verifyRoutes from "./modules/verification/routes";
import meRoutes from "./modules/account/routes";
import onlineTestimonyRoutes from "./modules/online-testimonies/routes";
import outboxRoutes from "./modules/outbox/routes";
import hookRoutes from "./modules/hooks/routes";

/** Past this, a request that succeeded is still logged (with its duration). */
const SLOW_REQUEST_MS = 500;

/** The longest URL answered: a place read with every filter set is about 7,000 characters. */
const URL_MAX = 8192;

/** Log lines waiting to be written, in bytes: past it, new lines are dropped, never kept in memory. */
const LOG_BUFFER_MAX = 1024 * 1024;

/** The whole-table reads of before the place reads: the site no longer asks for them. */
const LEGACY_READS = new Set(["/api/auditions", "/api/testimonies", "/api/map"]);

/**
 * Requests one visitor may send per minute to the routes that ask the
 * database or Auth every time: an emailed link's testimony, an audition by
 * its id, the deletion of one's account.
 */
const VISITOR_LIMITS: readonly { methods: readonly string[]; route: string; max: number }[] = [
  { methods: ["GET", "HEAD", "POST"], route: "/api/verify/:token", max: 30 },
  { methods: ["GET", "HEAD"], route: "/api/auditions/:id", max: 120 },
  { methods: ["DELETE"], route: "/api/me", max: 10 },
];

/** A matched route's pattern, without its trailing slash: "/api/map/" is "/api/map". */
function patternOf(req: FastifyRequest): string {
  const url = req.is404 ? "" : (req.routeOptions.url ?? "");
  return url.length > 1 ? url.replace(/\/+$/, "") : url;
}

/**
 * What the log says of a request's route: its pattern, never its URL (a
 * verification token in the path never reaches the logs). For a path no route
 * matches: the path without its query, cut short, each segment that is not a
 * short plain word replaced.
 */
export function loggedRoute(req: Pick<FastifyRequest, "is404" | "routeOptions" | "url">): string {
  if (!req.is404 && req.routeOptions.url) return req.routeOptions.url;
  const path = req.url.split("?", 1)[0].slice(0, 240);
  const shown = path
    .split("/")
    .map((segment) => (/^[A-Za-z0-9._~-]{0,24}$/.test(segment) ? segment : "…"))
    .join("/");
  return `(no route) ${shown.slice(0, 120)}`;
}

export function buildServer() {
  // Standard output, written behind the requests. When it drains slower than
  // lines arrive, at most LOG_BUFFER_MAX waits in memory.
  const logStream = pino.destination({ dest: 1, sync: false, maxLength: LOG_BUFFER_MAX });
  let droppedLines = 0;
  logStream.on("drop", () => droppedLines++);

  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // A request's bearer token, cookie or proxy secret never reaches the logs.
      redact: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-proxy-secret"]'],
      stream: logStream,
    },
    trustProxy: config.TRUST_PROXY || false,
    // The lines below (onResponse) replace Fastify's two per request: the map
    // poll every 2.5 s and a drill's tile burst wrote hundreds for nothing.
    logController: new LogController({ disableRequestLogging: true }),
    // A request's id is the server's own, never a header's: it is written in
    // the log and quoted by the generic error (see setErrorHandler).
    requestIdHeader: false,
    // What a body may weigh unless its route says otherwise (lib/bodyGuard).
    bodyLimit: DEFAULT_BODY_LIMIT,
    // A client that stops sending halfway is dropped after 30 s instead of
    // holding its socket; keep-alive outlives the proxies' idle timeout (a
    // socket the proxy still believes open must not be closed under it); and
    // a socket on which nothing moves is looked at every minute (see the
    // "timeout" listener below).
    requestTimeout: 30_000,
    keepAliveTimeout: 65_000,
    connectionTimeout: 60_000,
  });
  // A socket on which nothing moved for its time is closed, unless a request
  // on it is still being worked on with nothing sent yet (a slow handler is
  // not cut). So an answer its client does not read is closed within two
  // minutes: Node allows a write one more period when bytes moved since it
  // began.
  const working = new WeakSet<object>();
  app.addHook("onRequest", (req, _reply, done) => {
    if (req.raw.socket) working.add(req.raw.socket);
    done();
  });
  app.server.on("timeout", (socket) => {
    if (!working.has(socket)) socket.destroy();
  });
  // Once a minute, how many log lines were dropped, if any.
  const droppedTimer = setInterval(() => {
    if (droppedLines === 0) return;
    app.log.warn({ dropped: droppedLines }, "log lines dropped: the log was not read fast enough");
    droppedLines = 0;
  }, 60_000);
  droppedTimer.unref();
  app.addHook("onClose", async () => clearInterval(droppedTimer));
  for (const warning of configWarnings) app.log.warn(warning);
  setCacheLogger(app.log);
  setGeocodeLogger(app.log);
  setEmailLogger(app.log);

  // One line per request that failed or dawdled, none for the rest (see
  // loggedRoute for what it says of the route).
  app.addHook("onResponse", (req, reply, done) => {
    const status = reply.statusCode;
    const ms = reply.elapsedTime;
    if (status >= 400 || ms > SLOW_REQUEST_MS) {
      const line = { method: req.method, route: loggedRoute(req), status, ms };
      if (status >= 500) req.log.error(line, "request failed");
      else if (status >= 400) req.log.warn(line, "request refused");
      else req.log.info(line, "slow request");
    }
    done();
  });

  // What a client is told when a request fails. A 4xx (sensible's helpers,
  // the body parser, validation) and a deliberate 502/503/504 say what was
  // wrong, in their own words. A plain 500 — an upstream's raw error text,
  // an exception nobody mapped — is logged whole and answered with one
  // generic line and the request id to quote, so that PostgREST's constraint
  // names and column lists stay in the log.
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    if (status !== 500) return reply.send(err);
    req.log.error({ err }, "request failed");
    return reply.code(500).send({
      statusCode: 500,
      error: STATUS_CODES[500],
      message: `Une erreur est survenue (référence : ${req.id}).`,
    });
  });

  // Production pins the single web origin; in local development, accept any
  // localhost port so several dev servers (e.g. parallel Vite instances) can
  // reach the API.
  app.register(cors, {
    origin: isDev
      ? (origin, cb) =>
          cb(null, !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
      : config.WEB_ORIGIN,
    credentials: true,
    // A browser may keep a preflight's answer 2 h (Chrome's cap): the admin
    // UI's mutations stop paying an OPTIONS round trip each.
    maxAge: 7200,
    // How long a refused place read asks to wait (429, 503): the map's tree
    // retries after it. Not a safelisted header: unread cross-origin otherwise.
    exposedHeaders: ["Retry-After"],
  });
  // Every answer: its type is the one it states, and nothing keeps it unless
  // its route said how (the cached public reads set their own rule).
  app.addHook("onSend", (req, reply, payload, done) => {
    // From here the request's socket is written to: no longer "being worked on".
    if (req.raw.socket) working.delete(req.raw.socket);
    reply.header("X-Content-Type-Options", "nosniff");
    if (!reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
    done(null, payload);
  });
  // The map payloads are large JSON with very high entropy overlap. Gzip
  // alone: the cached reads hold their gzip ready, and no other encoding is
  // computed per request. A compressed request body is not inflated.
  app.register(compress, {
    global: true,
    threshold: 1024,
    encodings: ["gzip"],
    globalDecompression: false,
  });
  app.register(sensible);
  app.register(authPlugin);
  // REQUIRE_PROXY: nothing but the site's proxy gets through (see config),
  // apart from the health check and Supabase Auth's signed hook.
  if (config.REQUIRE_PROXY) {
    app.addHook("onRequest", async (req, reply) => {
      // The route Fastify matched, not the raw URL: no path trick
      // ("/api/hooks/../outbox") can borrow an open route's pass.
      const route = req.routeOptions.url ?? "";
      const open =
        route === "/health" || route === "/api/health" || route.startsWith("/api/hooks/");
      if (!open && !fromProxy(req)) {
        return reply.code(403).send({ error: "Only reachable through the site." });
      }
    });
  }
  // What is refused from a request's first line and headers, in this order,
  // after the CORS headers are set (a page on another origin reads the answer).
  app.register(
    fp(async (rules) => {
      rules.addHook("onRequest", async (req, reply) => {
        if (req.url.length > URL_MAX) {
          return reply.code(414).send({
            statusCode: 414,
            error: STATUS_CODES[414],
            message: "Adresse trop longue.",
            code: "uri_too_long",
          });
        }
        const route = patternOf(req);
        const read = req.method === "GET" || req.method === "HEAD";
        // Production's site reads places: the whole-table reads are not served there.
        if (config.APP_ENV === "production" && read && LEGACY_READS.has(route)) {
          return reply.notFound();
        }
        const limit = VISITOR_LIMITS.find(
          (l) => l.route === route && l.methods.includes(req.method),
        );
        if (limit) {
          const waitMs = takeHits([
            {
              key: `route:${limit.route}:${clientKey(visitorIp(req))}`,
              n: 1,
              max: limit.max * rateLimitFactor,
              windowMs: 60_000,
            },
          ]);
          if (waitMs > 0) {
            return reply
              .code(429)
              .header("Retry-After", String(Math.ceil(waitMs / 1000)))
              .send({
                statusCode: 429,
                error: STATUS_CODES[429],
                message: "Trop de requêtes. Réessayez dans une minute.",
                code: "too_many_requests",
              });
          }
        }
      });
    }),
  );
  // Who may write, and how many writes at once, before any body is read.
  app.register(writeGate);
  // The public form's captcha, when one is configured (lib/captcha).
  if (captchaRequired) {
    app.register(
      fp(async (form) => {
        form.addHook("onRequest", async (req, reply) => {
          if (req.method !== "POST" || patternOf(req) !== "/api/online-testimonies") return;
          if (await refuseWithoutCaptcha(req, reply)) return reply;
        });
      }),
    );
  }
  // The test outbox tags each email with whoever's action sent it: the rest
  // of every request runs knowing the request (see lib/email/outbox).
  if (emailMode === "outbox") {
    app.addHook("preHandler", (req, _reply, done) => runActing({ req }, done));
  }

  // Each route's body limit (lib/bodyGuard), set as the routes are added.
  applyBodyLimits(app);
  // The routes whose JSON bodies are checked before they are parsed.
  app.register(async (api) => {
    guardJsonBodies(api);
    api.register(healthRoutes);
    api.register(auditionRoutes, { prefix: "/api/auditions" });
    api.register(testimonyRoutes, { prefix: "/api/testimonies" });
    api.register(mapRoutes, { prefix: "/api/map" });
    api.register(adminRoutes, { prefix: "/api/admin" });
    api.register(placeRoutes, { prefix: "/api/admin/places" });
    // /api/places…, and an audition's testimony pages and the admin list's
    // filters beside /api/auditions (full paths).
    api.register(placeReadRoutes);
    api.register(verifyRoutes, { prefix: "/api/verify" });
    api.register(meRoutes, { prefix: "/api/me" });
    api.register(onlineTestimonyRoutes, { prefix: "/api/online-testimonies" });
    if (emailMode === "outbox") api.register(outboxRoutes, { prefix: "/api/outbox" });
  });
  // Supabase Auth's hook reads its body as text, with its own parser: its
  // signature covers the bytes as sent.
  if (config.SEND_EMAIL_HOOK_SECRET) app.register(hookRoutes, { prefix: "/api/hooks" });

  return app;
}
