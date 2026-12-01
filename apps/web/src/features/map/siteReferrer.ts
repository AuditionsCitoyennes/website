// What a map's requests to Mapbox say of the page they come from: the site's
// origin, whatever the page's own referrer policy is. Mapbox answers the
// site's token on the site's addresses only, and reads the address in the
// Referer header. A visitor's page keeps the policy of the address it was
// opened at through the whole visit, and a witness's link is opened with
// none sent (public/_headers).
//
// "strict-origin" sends the origin alone, never the page's path. On every
// other page it sends Mapbox what the site's policy
// (strict-origin-when-cross-origin) already sends to another site: the origin.
//
// A request's parameters go with it into Mapbox's workers, where the tiles
// are asked for. Mapbox's own calls (its usage events, its map session) go
// through no map's `transformRequest`: they keep the page's policy.

/** The hosts of Mapbox's styles, sprites, letters and tiles (the content
 *  security policy names the same, shared/boot/csp.ts). */
const MAPBOX_HOST = /^https:\/\/(?:api|[\w-]+\.tiles)\.mapbox\.com\//;

/** The site's origin, and nothing more of the page's address. */
const ORIGIN_ONLY = "strict-origin";

interface RequestParams {
  url: string;
  referrerPolicy?: ReferrerPolicy;
}

/**
 * A map's `transformRequest` whose requests to Mapbox name the site's origin.
 * `next`: the map's own `transformRequest`, if it has one; its answer is kept
 * as it is for any other host, `undefined` included (Mapbox reads it as "the
 * URL as it is").
 */
export function withSiteReferrer<A extends unknown[]>(
  next?: (
    url: string,
    type?: string,
    ...rest: A
  ) => RequestParams | undefined | Promise<RequestParams | undefined>,
) {
  return (
    url: string,
    type?: string,
    ...rest: A
  ): RequestParams | undefined | Promise<RequestParams | undefined> => {
    const named = (params: RequestParams | undefined): RequestParams | undefined => {
      const asked = params ?? { url };
      return MAPBOX_HOST.test(asked.url) ? { ...asked, referrerPolicy: ORIGIN_ONLY } : params;
    };
    const answer = next?.(url, type, ...rest);
    return answer instanceof Promise ? answer.then(named) : named(answer);
  };
}
