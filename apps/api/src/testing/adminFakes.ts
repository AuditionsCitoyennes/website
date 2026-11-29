import { FakeDb, fakeToken, type Row } from "./fakes";

// The people of the admin routes' tests, and a fake PostgREST that answers a
// read with the columns it selected (and an audition's testimonies embedded):
// what the public reads send is then what they asked for, as on the real one.

/** A super admin, two plain admins and an account without a role. */
export const PEOPLE = {
  superAdmin: "00000000-0000-4000-8000-0000000000aa",
  adminA: "00000000-0000-4000-8000-0000000000a1",
  adminB: "00000000-0000-4000-8000-0000000000b2",
  member: "00000000-0000-4000-8000-0000000000c3",
} as const;

export type Person = keyof typeof PEOPLE;

/** The headers of a request signed in as `who` (a session token through fakeToken). */
export const as = (who: Person) => ({ authorization: `Bearer ${fakeToken(PEOPLE[who])}` });

/** The journal lines written, as insert_audit_log received them. */
export type AuditCall = Row;

/**
 * GoTrue's users and the role rows for PEOPLE, and the journal function
 * (its lines kept in the array returned).
 */
export function seedPeople(db: FakeDb): AuditCall[] {
  db.users = Object.fromEntries(
    Object.entries(PEOPLE).map(([who, id]) => [id, { email: `${who}@example.test` }]),
  );
  db.tables.user_roles = [
    { user_id: PEOPLE.superAdmin, role: "super_admin" },
    { user_id: PEOPLE.adminA, role: "admin" },
    { user_id: PEOPLE.adminB, role: "admin" },
  ];
  const journal: AuditCall[] = [];
  db.rpcs.insert_audit_log = (args) => {
    journal.push(args);
    return null;
  };
  return journal;
}

/** A select's top-level columns and its embedded tables (`name(columns)`). */
function parseSelect(select: string): { columns: string[]; embeds: Map<string, string[]> } {
  const columns: string[] = [];
  const embeds = new Map<string, string[]>();
  let depth = 0;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i <= select.length; i++) {
    const c = select[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if ((c === "," && depth === 0) || i === select.length) {
      parts.push(select.slice(start, i).trim());
      start = i + 1;
    }
  }
  for (const part of parts) {
    const embed = /^(\w+)\((.*)\)$/.exec(part);
    if (embed)
      embeds.set(
        embed[1],
        embed[2].split(",").map((c) => c.trim()),
      );
    else columns.push(part);
  }
  return { columns, embeds };
}

const pick = (row: Row, columns: string[]): Row =>
  columns.includes("*")
    ? { ...row }
    : Object.fromEntries(columns.filter((c) => c in row).map((c) => [c, row[c]]));

/**
 * Over the fetch of the moment (testing/fakes.ts's installFakes first): the
 * reads of `db` answer the selected columns only, a table embedded under
 * another by its `<table>_id` column (an audition's testimonies by
 * audition_id), as PostgREST does. Returns the function that puts the
 * previous fetch back.
 */
export function installSelecting(db: FakeDb, origin: string): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await previous(input, init);
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const select = url.searchParams.get("select");
    if (url.origin !== origin || req.method !== "GET" || !select || res.status !== 200) return res;
    const table = url.pathname.replace(/^\/rest\/v1\//, "");
    if (table.startsWith("rpc/")) return res;
    const { columns, embeds } = parseSelect(select);
    const key = `${table.replace(/s$/, "")}_id`;
    const rows = (await res.json()) as Row[];
    const out = rows.map((row) => {
      const picked = pick(row, columns);
      for (const [child, childColumns] of embeds) {
        picked[child] = (db.tables[child] ?? [])
          .filter((c) => c[key] === row.id)
          .map((c) => pick(c, childColumns));
      }
      return picked;
    });
    const kept = new Headers(res.headers);
    kept.delete("content-length");
    return Response.json(out, { status: res.status, headers: kept });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

/**
 * `db` deletes an audition along with its last testimony, as the database's
 * trigger drop_emptied_audition does.
 */
export function dropEmptiedAuditions(db: FakeDb): void {
  const answer = db.answer.bind(db);
  db.answer = (method, url, headers, body) => {
    const held = (rows: Row[]) => new Set(rows.map((t) => t.audition_id));
    const before = held(db.tables.testimonies ?? []);
    const res = answer(method, url, headers, body);
    if (method === "DELETE" && url.pathname.endsWith("/testimonies")) {
      const now = held(db.tables.testimonies ?? []);
      db.tables.auditions = db.tables.auditions.filter((a) => !before.has(a.id) || now.has(a.id));
    }
    return res;
  };
}
