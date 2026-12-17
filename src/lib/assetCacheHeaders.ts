export const NO_CACHE_CONTROL = 'no-cache, no-store, must-revalidate';
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const NOT_FOUND_CACHE_CONTROL = 'no-store';

const STATIC_ASSET_EXTENSION_REGEX =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|webmanifest|json|txt|xml)$/i;

const NO_CACHE_ASSET_PATHS = new Set([
  '/',
  '/index.html',
  '/sw.js',
  '/registerSW.js',
  '/manifest.webmanifest',
  '/version.json',
]);

export function isStaticAssetPath(pathname: string): boolean {
  if (pathname.startsWith('/assets/')) {
    return true;
  }
  return STATIC_ASSET_EXTENSION_REGEX.test(pathname);
}

export function createNotFoundAssetResponse(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': NOT_FOUND_CACHE_CONTROL,
    },
  });
}

export function resolveAssetCacheControl(
  pathname: string,
  contentType?: string | null,
  status?: number
): string | null {
  if (typeof status === 'number' && status >= 400) {
    return NOT_FOUND_CACHE_CONTROL;
  }
  const isHtml =
    typeof contentType === 'string' && contentType.toLowerCase().includes('text/html');
  if (pathname.startsWith('/assets/') && !isHtml) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  if (NO_CACHE_ASSET_PATHS.has(pathname) || isHtml) {
    return NO_CACHE_CONTROL;
  }
  return null;
}

export function applyAssetCacheHeaders(pathname: string, response: Response): Response {
  const cacheControl = resolveAssetCacheControl(
    pathname,
    response.headers.get('Content-Type'),
    response.status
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
