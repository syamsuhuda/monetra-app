export const NO_CACHE_CONTROL = 'no-cache, no-store, must-revalidate';
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const NO_CACHE_ASSET_PATHS = new Set([
  '/',
  '/index.html',
  '/sw.js',
  '/registerSW.js',
  '/manifest.webmanifest',
  '/version.json',
]);

export function resolveAssetCacheControl(
  pathname: string,
  contentType?: string | null
): string | null {
  if (pathname.startsWith('/assets/')) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  if (
    NO_CACHE_ASSET_PATHS.has(pathname) ||
    (typeof contentType === 'string' && contentType.toLowerCase().includes('text/html'))
  ) {
    return NO_CACHE_CONTROL;
  }
  return null;
}

export function applyAssetCacheHeaders(pathname: string, response: Response): Response {
  const cacheControl = resolveAssetCacheControl(
    pathname,
    response.headers.get('Content-Type')
  );
  if (!cacheControl) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
