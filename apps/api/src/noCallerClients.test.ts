import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// The API reads and writes its data with the service role only: outside
// src/lib, no module reaches the database through the caller's token
// (req.supabase, clientForToken) or the public key (publicClient). The cutover
// SQL (supabase/cutover/) takes every privilege on the data from those two
// roles; this is what lets the API keep working once it is applied. src/lib
// keeps them for a setup without the service key, and for Auth.

const SRC = fileURLToPath(new URL(".", import.meta.url));
const CALLER_CLIENTS = new Set(["clientForToken", "publicClient"]);

/** Where a source reaches a caller's client: "line: what", comments and strings aside. */
function callerClientUses(source: string, fileName = "module.ts"): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const at = (node: ts.Node, what: string) =>
    found.push(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${what}`);
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && CALLER_CLIENTS.has(node.text)) at(node, node.text);
    else if (ts.isPropertyAccessExpression(node) && node.name.text === "supabase") {
      at(node, node.getText());
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "supabase"
    ) {
      at(node, node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The modules of the server outside src/lib: no test, no test helper. */
function modules(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ["lib", "testing"].includes(relative(SRC, path)) ? [] : modules(path);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

test("each way of reaching a caller's client is found, and nothing else", () => {
  const source = `
    import { adminClient, publicClient } from "../../lib/supabase";
    import { clientForToken as forToken } from "../../lib/supabase";
    // req.supabase in a comment, and "publicClient" in a string, are not uses.
    const label = "req.supabase";
    export async function read(req: FastifyRequest) {
      await req.supabase.from("auditions").select("id");
      const c = req["supabase"];
      return adminClient.rpc("place_facets");
    }
  `;
  assert.deepEqual(callerClientUses(source), [
    "2: publicClient",
    "3: clientForToken",
    "7: req.supabase",
    `8: req["supabase"]`,
  ]);
});

test("outside src/lib, the API reaches its data through the service role only", () => {
  const files = modules(SRC);
  assert.ok(files.some((f) => f.endsWith(join("modules", "admin", "routes.ts"))));
  const uses = files.flatMap((f) =>
    callerClientUses(readFileSync(f, "utf8"), f).map((use) => `${relative(SRC, f)}:${use}`),
  );
  assert.deepEqual(uses, []);
});
