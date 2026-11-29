import type { FastifyInstance } from "fastify";

// How much a request body may hold, by size and by shape. A parsed JSON body
// takes many times its bytes on the heap when it is made of nested or empty
// containers, so a body is bounded twice before it is parsed: by the bytes
// its route needs, and by how deep and how fragmented its JSON may be.

const KIB = 1024;

/** What a route may be sent when neither it nor ROUTE_BODY_LIMITS says more. */
export const DEFAULT_BODY_LIMIT = 16 * KIB;

/**
 * The routes that take more than the default, by method and pattern. Each
 * figure follows what its schema accepts (packages/shared/src/schemas.ts): an
 * audition created with its testimonies; an audition's text; one testimony;
 * Supabase Auth's hook, whose body carries the account's profile.
 */
export const ROUTE_BODY_LIMITS: Readonly<Record<string, number>> = {
  "POST /api/auditions": 1536 * KIB,
  "PATCH /api/auditions/:id": 512 * KIB,
  "POST /api/testimonies": 128 * KIB,
  "PATCH /api/testimonies/:id": 128 * KIB,
  "POST /api/hooks/send-email": 64 * KIB,
};

/** How deep a JSON body may nest: the deepest schema has four levels. */
export const JSON_MAX_DEPTH = 32;
/**
 * How many structural characters ({ } [ ] , :) a JSON body may hold. The
 * largest body a schema accepts, an audition with 200 testimonies and their
 * themes, has about 6,000.
 */
export const JSON_MAX_TOKENS = 20_000;

/** A route's pattern as the table spells it: "/api/auditions/" is "/api/auditions". */
function patternOf(url: string): string {
  return url.length > 1 ? url.replace(/\/+$/, "") : url;
}

/**
 * Gives every route registered after the call its body limit from
 * ROUTE_BODY_LIMITS. A limit a route sets itself wins; the others keep the
 * server's default.
 */
export function applyBodyLimits(app: FastifyInstance): void {
  app.addHook("onRoute", (route) => {
    if (route.bodyLimit !== undefined) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      const limit = ROUTE_BODY_LIMITS[`${method} ${patternOf(route.url)}`];
      if (limit !== undefined) route.bodyLimit = limit;
    }
  });
}

/**
 * Why a JSON body is refused before it is parsed (null: it may be parsed):
 * nested deeper than JSON_MAX_DEPTH, or more than JSON_MAX_TOKENS structural
 * characters. Read on the bytes, strings skipped; whether the text is valid
 * JSON is left to the parser.
 */
export function jsonShapeProblem(body: Uint8Array): string | null {
  let depth = 0;
  let tokens = 0;
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const byte = body[i];
    if (inString) {
      // An escaped character, whatever it is, does not end the string.
      if (byte === 0x5c) i++;
      else if (byte === 0x22) inString = false;
      continue;
    }
    if (byte === 0x22) {
      inString = true;
    } else if (byte === 0x7b || byte === 0x5b) {
      if (++depth > JSON_MAX_DEPTH) return "Corps de requête refusé : JSON trop imbriqué.";
      tokens++;
    } else if (byte === 0x7d || byte === 0x5d) {
      depth--;
      tokens++;
    } else if (byte === 0x2c || byte === 0x3a) {
      tokens++;
    } else {
      continue;
    }
    if (tokens > JSON_MAX_TOKENS) return "Corps de requête refusé : JSON trop fragmenté.";
  }
  return null;
}

/**
 * Reads the JSON bodies of this instance's routes (and of the plugins
 * registered inside it): the bytes are checked by jsonShapeProblem — a 400
 * when they are refused — then handed to Fastify's own JSON parser.
 */
export function guardJsonBodies(app: FastifyInstance): void {
  const parse = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser<Buffer>("application/json", { parseAs: "buffer" }, (req, body, done) => {
    const problem = jsonShapeProblem(body);
    if (problem) {
      done(Object.assign(new Error(problem), { statusCode: 400 }));
      return;
    }
    parse(req, body.toString("utf8"), done);
  });
}
