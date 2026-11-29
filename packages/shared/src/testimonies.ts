import type { AdminTestimony, Audition } from "./db";

/** Public testimony shape (subset of columns) joined with its audition. */
export interface PublicTestimony {
  id: string;
  person_name: string;
  person_info: string | null;
  content: string;
  topics: string[] | null;
  verification_status: string | null;
  created_at: string | null;
  audition: {
    id: string;
    title: string;
    location: string;
    date: string;
  } | null;
}

/**
 * An audition as the public reads send it (/api/auditions, /api/auditions/:id):
 * what a page shows and where the map puts it — never its author, its last
 * edit time or the placement job's bookkeeping.
 */
export type PublicAudition = Pick<
  Audition,
  | "id"
  | "title"
  | "date"
  | "location"
  | "content"
  | "status"
  | "audition_en_ligne"
  | "citycode"
  | "place"
  | "lat"
  | "lng"
  | "created_at"
>;

/** One published audition with the testimonies a visitor may read. */
export interface PublicAuditionDetail extends PublicAudition {
  testimonies: Omit<PublicTestimony, "audition">[];
}

/**
 * A testimony as the admin list of one audition gets it. `email_unsent`: it
 * waits for its witness, and no verification email for its current address
 * was accepted by the email provider yet (« Renvoyer l'email »).
 */
export type ManagedTestimony = AdminTestimony & { email_unsent: boolean };

/** An online testimony a super admin reviews: validated by its witness lately. */
export interface RecentOnlineTestimony {
  id: string;
  person_name: string;
  person_info: string | null;
  content: string;
  verified_at: string;
  audition: { id: string; title: string; location: string; date: string };
}
