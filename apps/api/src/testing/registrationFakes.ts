import { randomUUID } from "node:crypto";
import { FakeDb, SUPABASE_URL, type Row } from "./fakes";

// In-process stand-ins for what a registration decision talks to, over
// testing/fakes.ts's FakeDb, for node:test: Auth's accounts (GoTrue's admin
// routes: an account read, banned or unbanned, its password replaced, which
// ends its sessions, deleted; a recovery link made; requests of the account's
// own sessions still under way, which land when the API waits for them),
// the four server functions of the registrations (approve_registration,
// registration_candidates, role_holders, audit_entries) as their migration
// defines them, the journal, and Resend. Every effect is written down in
// order in `events`, so a test reads what happened before what. Sessions are
// signed in with fakeToken (testing/fakes.ts), the account's id as `sub`.

const RESEND = "https://api.resend.com";

export interface FakeAccount {
  id: string;
  email: string | null;
  confirmed: boolean;
  username: string | null;
  bio: string | null;
  /** The password Auth holds, if any. */
  password: string | null;
  /** Its identities' providers ("email" for a password account). */
  providers: string[];
  /** A provider identity whose provider did not vouch for the address. */
  unverifiedIdentity: boolean;
  /** How many sessions the account has open. */
  sessions: number;
  /** Until when Auth refuses its sign-ins and refreshes. */
  bannedUntil: string | null;
  createdAt: string;
}

export interface SentEmail {
  to: string[];
  subject: string;
  html: string;
  text: string;
}

export class FakeAccounts {
  accounts = new Map<string, FakeAccount>();
  /** Every effect, in order: "ban <id>", "unban <id>", "settle", "password <id>",
   *  "approve <id>", "delete <id>", "link <email>", "audit <action>", "email <to>",
   *  and what a request under way writes when it lands. */
  events: string[] = [];
  /** Requests to Auth already under way (a sign-in, a session's password
   *  change): each lands at the API's next wait for them (settle). */
  underWay: (() => void)[] = [];
  emails: SentEmail[] = [];
  audit: Row[] = [];
  /** Arguments audit_entries was called with. */
  auditPages: Row[] = [];
  /** Answer Resend's calls with this status (a refusal). */
  resendStatus = 200;
  /** Make generate_link fail. */
  linkFails = false;

  constructor(private db: FakeDb) {
    db.tables.user_roles ??= [];
    db.rpcs.approve_registration = (args) =>
      this.approve(String(args.p_user_id), args.p_dry_run === true);
    db.rpcs.registration_candidates = () => this.candidates();
    db.rpcs.role_holders = () => this.roleHolders();
    db.rpcs.audit_entries = (args) => {
      this.auditPages.push(args);
      return [];
    };
    db.rpcs.insert_audit_log = (args) => {
      this.audit.push(args);
      this.events.push(`audit ${String(args.p_action)}`);
      return null;
    };
  }

  /** Forget every account, role, effect and setting. */
  reset(): void {
    for (const id of this.accounts.keys()) delete this.db.users[id];
    this.accounts.clear();
    this.db.tables.user_roles = [];
    this.events = [];
    this.emails = [];
    this.audit = [];
    this.auditPages = [];
    this.resendStatus = 200;
    this.linkFails = false;
    this.underWay = [];
  }

  /** The API waits for Auth's requests under way: they land now, in the order they started. */
  settle(): void {
    this.events.push("settle");
    const landing = this.underWay;
    this.underWay = [];
    for (const land of landing) land();
  }

  /** An account, confirmed with a password unless told otherwise; a session of it signs in. */
  add(fields: Partial<FakeAccount> = {}): FakeAccount {
    const id = fields.id ?? randomUUID();
    const account: FakeAccount = {
      id,
      email: `${id.slice(0, 8)}@example.test`,
      confirmed: true,
      username: null,
      bio: null,
      password: "chosen-at-sign-up",
      providers: ["email"],
      unverifiedIdentity: false,
      sessions: 1,
      bannedUntil: null,
      createdAt: new Date().toISOString(),
      ...fields,
    };
    this.accounts.set(id, account);
    this.db.users[id] = { email: account.email };
    return account;
  }

  /** Give an account a role, as the database holds it. */
  grant(id: string, role: "admin" | "super_admin"): void {
    this.db.tables.user_roles.push({
      id: randomUUID(),
      user_id: id,
      role,
      created_at: new Date().toISOString(),
    });
  }

  rolesOf(id: string): string[] {
    return this.db.tables.user_roles.filter((r) => r.user_id === id).map((r) => String(r.role));
  }

  // ---- The server functions ----

  private approve(id: string, dryRun: boolean): Row {
    const a = this.accounts.get(id);
    const answer = (outcome: string, sessionsEnded = false) => ({
      outcome,
      email: a?.email ?? null,
      username: a?.username ?? null,
      has_password: a ? a.password !== null : null,
      sessions_ended: sessionsEnded,
    });
    if (!a) return answer("not_found");
    if (!a.confirmed || !a.email) return answer("not_confirmed");
    if (this.rolesOf(id).length > 0) return answer("not_pending");
    if (a.unverifiedIdentity) return answer("unverified_identity");
    if (dryRun) return answer("approvable");
    this.grant(id, "admin");
    a.sessions = 0;
    this.events.push(`approve ${id}`);
    return answer("approved", true);
  }

  private candidates(): Row[] {
    return [...this.accounts.values()]
      .filter((a) => a.confirmed && a.email && this.rolesOf(a.id).length === 0)
      .map((a) => ({
        user_id: a.id,
        email: a.email,
        username: a.username,
        bio: a.bio,
        created_at: a.createdAt,
        email_confirmed_at: a.createdAt,
        last_sign_in_at: null,
        providers: a.providers,
        has_password: a.password !== null,
      }));
  }

  private roleHolders(): Row[] {
    return this.db.tables.user_roles.map((r) => {
      const a = this.accounts.get(String(r.user_id));
      return {
        ...r,
        email: a?.email ?? null,
        username: a?.username ?? null,
        providers: a?.providers ?? [],
      };
    });
  }

  // ---- Auth's admin routes and Resend ----

  async answer(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    if (url.origin === RESEND && req.method === "POST" && url.pathname === "/emails") {
      const email = (await req.json()) as SentEmail;
      if (this.resendStatus !== 200) return new Response("refused", { status: this.resendStatus });
      this.emails.push(email);
      this.events.push(`email ${email.to.join(",")}`);
      return Response.json({ id: randomUUID() });
    }
    if (url.origin !== SUPABASE_URL) return null;
    const user = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
    if (user) {
      const a = this.accounts.get(user[1]);
      const missing = () =>
        Response.json(
          { code: 404, error_code: "user_not_found", msg: "User not found" },
          { status: 404 },
        );
      if (!a) return missing();
      const asUser = () => ({
        id: a.id,
        email: a.email,
        banned_until: a.bannedUntil,
        identities: a.providers.map((provider) => ({ id: randomUUID(), provider })),
      });
      if (req.method === "GET") return Response.json(asUser());
      if (req.method === "PUT") {
        const body = (await req.json()) as { password?: string; ban_duration?: string };
        if (body.ban_duration === "none") {
          a.bannedUntil = null;
          this.events.push(`unban ${a.id}`);
        } else if (body.ban_duration !== undefined) {
          const seconds = Number(/^(\d+)s$/.exec(body.ban_duration)?.[1]);
          a.bannedUntil = new Date(Date.now() + seconds * 1000).toISOString();
          this.events.push(`ban ${a.id}`);
        }
        if (body.password !== undefined) {
          a.password = body.password;
          a.sessions = 0;
          this.events.push(`password ${a.id}`);
        }
        return Response.json(asUser());
      }
      if (req.method === "DELETE") {
        this.accounts.delete(a.id);
        delete this.db.users[a.id];
        // The roles follow the account (user_roles.user_id references it).
        this.db.tables.user_roles = this.db.tables.user_roles.filter((r) => r.user_id !== a.id);
        this.events.push(`delete ${a.id}`);
        return Response.json({ id: a.id });
      }
    }
    if (url.pathname === "/auth/v1/admin/generate_link" && req.method === "POST") {
      const body = (await req.json()) as { type: string; email: string };
      if (this.linkFails) return Response.json({ msg: "down" }, { status: 500 });
      const redirect = url.searchParams.get("redirect_to") ?? "";
      this.events.push(`link ${body.email}`);
      return Response.json({
        id: randomUUID(),
        email: body.email,
        action_link: `${SUPABASE_URL}/auth/v1/verify?token=hashed&type=${body.type}&redirect_to=${encodeURIComponent(redirect)}`,
        email_otp: "000000",
        hashed_token: "hashed",
        redirect_to: redirect,
        verification_type: body.type,
      });
    }
    return null;
  }
}

/** Route Auth's admin routes and Resend to `accounts`, the rest to the fetch of the moment (installFakes first). */
export function installRegistrationFakes(accounts: FakeAccounts): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    return (await accounts.answer(req.clone())) ?? previous(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}
