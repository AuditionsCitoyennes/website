import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AuditLogRow } from "@ac/shared";
import { actorLabel, formatDetails } from "./auditEntry";

const entry = (fields: Partial<AuditLogRow>): AuditLogRow => ({
  id: "1",
  action: "account_deleted",
  target_type: "user",
  target_id: "x",
  metadata: null,
  created_at: "2026-11-29T10:00:00Z",
  user_email: null,
  ...fields,
});

test("the author is the account the entry is tied to, never its metadata", () => {
  assert.equal(actorLabel(entry({ user_email: "admin@example.test" })), "admin@example.test");
  // An entry whose author's account is gone says so, whatever its metadata claims.
  for (const action of ["account_deleted", "registration_approved", "audition_deleted"]) {
    const claims = { target_email: "founder@example.test", by_witness: true };
    assert.equal(actorLabel(entry({ action, metadata: claims })), "Sans auteur enregistré");
  }
  assert.equal(
    actorLabel(entry({ action: "testimony_verified" })),
    "Témoin (lien de vérification)",
  );
  assert.equal(
    actorLabel(entry({ action: "testimony_submitted" })),
    "Visiteur (formulaire Témoigner)",
  );
});

test("the metadata stays in the details", () => {
  const meta = { target_email: "person@example.test", target_username: "Camille" };
  assert.equal(
    formatDetails(entry({ action: "registration_declined", metadata: meta })),
    "person@example.test (Camille)",
  );
  assert.equal(
    formatDetails(
      entry({
        action: "audition_deleted",
        target_type: "audition",
        metadata: { title: "Lyon", emptied: true, by_witness: true },
      }),
    ),
    "« Lyon » · supprimée avec son dernier témoignage · retiré par le témoin",
  );
});
