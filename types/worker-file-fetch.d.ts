// Workers-only fetch extension used by the Telegram origin reader. Do not
// loosen standard RequestInit or accept arbitrary Cloudflare options. The
// only additional call shape admitted here explicitly disables edge caching.
declare function fetch(
  target: RequestInfo | URL,
  init: RequestInit & { cf: { cacheTtl: 0; cacheEverything: false } },
): Promise<Response>;
