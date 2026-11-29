import { strict as assert } from "node:assert";
import { test } from "node:test";
import { signInMethods, signsInWithPassword } from "./signInMethods";

test("the sign-in methods read from the account's providers", () => {
  assert.equal(signInMethods(["email"]), "mot de passe");
  assert.equal(signInMethods(["google"]), "Google");
  assert.equal(signInMethods(["email", "google"]), "mot de passe, Google");
  assert.equal(signInMethods(["keycloak"]), "keycloak");
  assert.equal(signInMethods(["constructor"]), "constructor");
  assert.equal(signInMethods([]), "aucune");
  assert.equal(signsInWithPassword(["email", "google"]), true);
  assert.equal(signsInWithPassword(["google"]), false);
});
