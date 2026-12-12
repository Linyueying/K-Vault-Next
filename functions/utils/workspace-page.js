// @ts-check

/**
 * Serve a public, data-free entry document without changing the browser URL.
 * The original route still controls middleware, authorization, and client state;
 * only the static asset lookup is redirected internally.
 * @param {{request: Request, env?: {ASSETS?: {fetch: (request: Request) => Promise<Response>}},
 *   next?: (request: Request) => Promise<Response>}} context
 * @param {'/'|'/admin.html'|'/upload.html'} [documentPath]
 * @returns {Promise<Response>}
 */
export async function serveWorkspacePage(context, documentPath = '/') {
  const method = context.request.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
  }

  const assetRequest = new Request(new URL(documentPath, context.request.url), { method });
  const asset = context.env?.ASSETS;
  const response = asset?.fetch ? await asset.fetch(assetRequest) : await context.next?.(assetRequest);
  if (!response?.ok || !/^text\/html(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '')) {
    return new Response(method === 'HEAD' ? null : 'Workspace unavailable', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  // A previous deploy may have served a different document at this same URL.
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(method === 'HEAD' ? null : response.body, { status: response.status, headers });
}
