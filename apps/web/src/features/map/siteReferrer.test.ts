// What a map's requests say of the page (siteReferrer.ts): the origin policy
// on the requests to Mapbox, the map's own answer left as it is on every
// other, the labels' gate around it, and the maps made with it. Run with
// `node --import tsx --test` (root "test:scripts"). Pure: no Vue component, no
// DOM; the last test reads the sources without running them.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { TILE_REQUEST, tilesAfterFont } from "./glyphSwitch";
import { withSiteReferrer } from "./siteReferrer";

const TILE = "https://api.mapbox.com/v4/some.tileset/3/4/2.vector.pbf?access_token=x";
const named = (url: string) => ({ url, referrerPolicy: "strict-origin" });

test("every request to Mapbox names the site's origin, its URL untouched", () => {
  const request = withSiteReferrer();
  for (const [url, type] of [
    ["https://api.mapbox.com/styles/v1/o/s?sdk=js-3.34.1&access_token=x", "Style"],
    ["https://api.mapbox.com/styles/v1/o/s/iconset.pbf?access_token=x", "Iconset"],
    ["https://api.mapbox.com/styles/v1/o/s/sprite@2x.png?access_token=x", "SpriteImage"],
    ["https://api.mapbox.com/fonts/v1/o/F/0-255.pbf?access_token=x", "Glyphs"],
    ["https://api.mapbox.com/v4/some.tileset.json?secure&access_token=x", "Source"],
    [TILE, TILE_REQUEST],
    ["https://a.tiles.mapbox.com/v4/some.tileset/3/4/2.vector.pbf", TILE_REQUEST],
  ]) {
    assert.deepEqual(request(url!, type), named(url!), url);
  }
});

test("a request to any other host is answered as without it", () => {
  const request = withSiteReferrer();
  for (const url of [
    "ac-dem://fr/3/4/2",
    "https://www.example.org/map-data/fr/outlines.json",
    "/map-data/fr/outlines.json",
    "data:image/png;base64,AAAA",
    "http://api.mapbox.com/v4/x",
    "https://api.mapbox.com.example.org/v4/x",
    "https://api.mapbox.com@example.org/v4/x",
    "https://example.org/https://api.mapbox.com/v4/x",
    "https://notapi.mapbox.com/v4/x",
  ]) {
    assert.equal(request(url, TILE_REQUEST), undefined, url);
  }
});

test("the map's own answer is kept, with its arguments, and named only when it asks Mapbox", async () => {
  const seen: unknown[] = [];
  const elsewhere = { url: "data:image/png;base64,AAAA" };
  const request = withSiteReferrer((url, type, opts?: { tag: string }) => {
    seen.push([url, type, opts?.tag]);
    if (url.startsWith("ac-dem:")) return Promise.resolve(elsewhere);
    return url.startsWith("https:") ? { url, credentials: "include" } : undefined;
  });

  assert.equal(await request("ac-dem://fr/3/4/2", TILE_REQUEST, { tag: "a" }), elsewhere);
  assert.deepEqual(request(TILE, TILE_REQUEST, { tag: "b" }), {
    ...named(TILE),
    credentials: "include",
  });
  assert.deepEqual(seen, [
    ["ac-dem://fr/3/4/2", TILE_REQUEST, "a"],
    [TILE, TILE_REQUEST, "b"],
  ]);

  // What counts is where the request goes, not what was asked for.
  const moved = withSiteReferrer(() => elsewhere);
  assert.equal(moved(TILE, TILE_REQUEST), elsewhere);
  const brought = withSiteReferrer(() => Promise.resolve({ url: TILE }));
  assert.deepEqual(await brought("ac-dem://fr/3/4/2", TILE_REQUEST), named(TILE));
});

test("each request gets parameters of its own: Mapbox writes in them", () => {
  const request = withSiteReferrer();
  assert.notEqual(request(TILE, TILE_REQUEST), request(TILE, TILE_REQUEST));

  // The map's own answer too: copied, not written in.
  const kept = { url: TILE };
  const asked = withSiteReferrer(() => kept);
  assert.deepEqual(asked(TILE, TILE_REQUEST), named(TILE));
  assert.notEqual(asked(TILE, TILE_REQUEST), asked(TILE, TILE_REQUEST));
  assert.deepEqual(kept, { url: TILE });
});

test("behind the labels' gate: a held tile is named too, and is not sent sooner", async () => {
  let settle: () => void = () => {};
  const font = new Promise<void>((r) => (settle = r));
  let asked = 0;
  const request = tilesAfterFont(
    () => font,
    withSiteReferrer(() => void asked++),
  );
  const style = "https://api.mapbox.com/styles/v1/o/s?access_token=x";
  assert.deepEqual(request(style, "Style"), named(style));
  const held = request(TILE, TILE_REQUEST);
  await Promise.resolve();
  assert.equal(asked, 1, "the tile waits for the font");
  settle();
  assert.deepEqual(await held, named(TILE));
});

test("every map of the app is made with it", () => {
  const src = new URL("../../", import.meta.url);
  const makers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|vue)$/.test(f) && !f.endsWith(".test.ts"))
    .filter((f) => /new mapboxgl\.Map\(/.test(readFileSync(new URL(f, src), "utf8")));
  assert.deepEqual(makers.sort(), [
    "features/map/GeoDrillMap.vue",
    "features/map/plateau/mapSnapshot.ts",
  ]);
  for (const f of makers) {
    assert.match(
      readFileSync(new URL(f, src), "utf8"),
      /transformRequest: labelTileGate\(\s*withSiteReferrer\(/,
      f,
    );
  }
});
