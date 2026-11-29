import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { FakeDb, fakeEnv, installFakes } from "../../testing/fakes";

// Without the service role, the emailed link's routes answer 503 with a fixed
// text and ask the database nothing: the times its rules are counted from are
// the server's to read.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-verify-no-service-role-"));
fakeEnv(cacheDir, { SUPABASE_SERVICE_ROLE_KEY: "" });
const db = new FakeDb();
const restore = installFakes({ db });
after(async () => {
  restore();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("the link's routes without the service role: 503, a fixed text, no database call", async () => {
  const { buildServer } = await import("../../server");
  const app = buildServer();
  await app.ready();
  try {
    const url = "/api/verify/11111111-2222-4333-8444-555555555555";
    for (const res of [
      await app.inject({ method: "GET", url }),
      await app.inject({ method: "POST", url, payload: { action: "reject" } }),
    ]) {
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.json(), {
        error: "La vérification des témoignages est momentanément indisponible.",
      });
    }
    assert.ok(!db.requests.some((r) => r.url.pathname.startsWith("/rest/v1/testimonies")));
  } finally {
    await app.close();
  }
});
