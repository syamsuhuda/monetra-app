import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_PAGE_LIMIT = 100;
const DEFAULT_MAX_PAGES = 1000;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_TIMEOUT_MS = 30_000;
const EMPTY_FOLDER_MARKER = '.emptyFolderPlaceholder';

/**
 * Extracts a stable incremental comparison signature for a Supabase Storage object entry.
 */
export function buildObjectSignature(entry) {
  const meta = entry && typeof entry.metadata === 'object' && entry.metadata !== null
    ? entry.metadata
    : {};
  const updatedAt = typeof entry?.updated_at === 'string' && entry.updated_at.trim()
    ? entry.updated_at.trim()
    : null;
  const rawEtag = typeof meta.eTag === 'string'
    ? meta.eTag
    : typeof meta.etag === 'string'
      ? meta.etag
      : null;
  const etag = rawEtag && rawEtag.trim() ? rawEtag.trim() : null;
  const size = typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size >= 0
    ? meta.size
    : null;
  return { updatedAt, etag, size };
}

/**
 * Returns true when an object must be downloaded (new, modified signature, missing local file,
 * or lacks any reliable remote metadata identifier).
 */
export function shouldDownloadObject(previousSig, nextSig, localExists) {
  if (!localExists) return true;
  if (!previousSig || typeof previousSig !== 'object') return true;
  const hasIdentifier =
    nextSig.updatedAt !== null || nextSig.etag !== null || nextSig.size !== null;
  if (!hasIdentifier) return true;

  return (
    previousSig.updatedAt !== nextSig.updatedAt ||
    previousSig.etag !== nextSig.etag ||
    previousSig.size !== nextSig.size
  );
}

/**
 * Maps a remote storage key to a safe local path strictly inside `mirrorDir`.
 */
export function resolveSafeLocalPath(mirrorDir, objectKey) {
  if (typeof objectKey !== 'string' || !objectKey.trim()) {
    throw new Error('Invalid empty storage object key');
  }
  if (objectKey.includes('\0') || objectKey.startsWith('/') || objectKey.startsWith('\\')) {
    throw new Error(`Unsafe storage object key: ${objectKey}`);
  }
  const normalizedSegments = objectKey.split('/').filter((seg) => seg.length > 0);
  if (normalizedSegments.length === 0 || normalizedSegments.some((seg) => seg === '.' || seg === '..' || seg.includes('\\'))) {
    throw new Error(`Unsafe storage object key segment: ${objectKey}`);
  }
  const rootAbs = path.resolve(mirrorDir);
  const targetAbs = path.resolve(rootAbs, ...normalizedSegments);
  if (targetAbs !== rootAbs && !targetAbs.startsWith(`${rootAbs}${path.sep}`)) {
    throw new Error(`Storage object path escapes mirror directory: ${objectKey}`);
  }
  return targetAbs;
}

function encodeObjectPath(objectKey) {
  return objectKey
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function readManifest(manifestPath) {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.objects &&
      typeof parsed.objects === 'object' &&
      !Array.isArray(parsed.objects)
    ) {
      return parsed;
    }
  } catch {
    // Missing or unreadable manifest triggers a safe fresh sync.
  }
  return { version: 1, bucket: null, lastSyncedAt: null, objects: {} };
}

async function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Recursively lists all file objects in a Supabase Storage bucket with pagination support.
 */
export async function listBucketObjectsRecursive({
  supabaseUrl,
  serviceRoleKey,
  bucket,
  fetchImpl = globalThis.fetch,
  pageLimit = DEFAULT_PAGE_LIMIT,
  maxPages = DEFAULT_MAX_PAGES,
  maxDepth = DEFAULT_MAX_DEPTH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const baseUrl = supabaseUrl.replace(/\/+$/, '');
  const listEndpoint = `${baseUrl}/storage/v1/object/list/${encodeURIComponent(bucket)}`;
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
  };

  const results = [];
  const queue = [{ prefix: '', depth: 0 }];
  const visitedPrefixes = new Set(['']);

  while (queue.length > 0) {
    const current = queue.shift();
    if (current.depth > maxDepth) {
      throw new Error(`Storage folder nesting exceeded maxDepth=${maxDepth}`);
    }

    let offset = 0;
    let pagesFetched = 0;

    while (true) {
      pagesFetched += 1;
      if (pagesFetched > maxPages) {
        throw new Error(`Storage pagination exceeded maxPages=${maxPages} for prefix "${current.prefix}"`);
      }

      const response = await fetchImpl(listEndpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prefix: current.prefix,
          limit: pageLimit,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Storage list failed (HTTP ${response.status}) for prefix "${current.prefix}"`);
      }

      const entries = await response.json();
      if (!Array.isArray(entries)) {
        throw new Error('Storage list API returned non-array payload');
      }

      for (const entry of entries) {
        const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
        if (!name || name === EMPTY_FOLDER_MARKER) continue;

        const fullPath = current.prefix ? `${current.prefix}/${name}` : name;
        const isFolder = entry.id === null || entry.id === undefined;

        if (isFolder) {
          if (!visitedPrefixes.has(fullPath)) {
            visitedPrefixes.add(fullPath);
            queue.push({ prefix: fullPath, depth: current.depth + 1 });
          }
          continue;
        }

        results.push({
          path: fullPath,
          signature: buildObjectSignature(entry),
        });
      }

      if (entries.length < pageLimit) {
        break;
      }
      offset += pageLimit;
    }
  }

  return results;
}

/**
 * Incrementally mirrors objects from a Supabase Storage bucket into `mirrorDir`.
 * Only new/changed/missing files are downloaded to minimize Supabase egress.
 */
export async function syncStorageBucket({
  supabaseUrl,
  serviceRoleKey,
  bucket = 'chat-images',
  mirrorDir,
  manifestPath,
  prune = false,
  fetchImpl = globalThis.fetch,
  pageLimit = DEFAULT_PAGE_LIMIT,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  }
  if (!mirrorDir || !manifestPath) {
    throw new Error('STORAGE_MIRROR_DIR and STORAGE_MANIFEST_PATH are required');
  }

  const baseUrl = supabaseUrl.replace(/\/+$/, '');
  await fs.mkdir(mirrorDir, { recursive: true });
  const manifest = await readManifest(manifestPath);
  const previousObjects = manifest.objects && typeof manifest.objects === 'object'
    ? manifest.objects
    : {};

  const remoteObjects = await listBucketObjectsRecursive({
    supabaseUrl: baseUrl,
    serviceRoleKey,
    bucket,
    fetchImpl,
    pageLimit,
    timeoutMs,
  });

  const nextObjects = {};
  const remotePathSet = new Set();
  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  let removed = 0;
  let bytesDownloaded = 0;

  for (const item of remoteObjects) {
    remotePathSet.add(item.path);
    const localPath = resolveSafeLocalPath(mirrorDir, item.path);
    const exists = await fileExists(localPath);
    const prevSig = previousObjects[item.path];

    if (!shouldDownloadObject(prevSig, item.signature, exists)) {
      nextObjects[item.path] = item.signature;
      skipped += 1;
      continue;
    }

    const downloadUrl = `${baseUrl}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPath(item.path)}`;
    try {
      const response = await fetchImpl(downloadUrl, {
        method: 'GET',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        failed += 1;
        console.warn(`[sync-storage] Download failed (HTTP ${response.status}) for ${item.path}`);
        continue;
      }

      const buf = Buffer.from(await response.arrayBuffer());
      await writeFileAtomic(localPath, buf);
      nextObjects[item.path] = item.signature;
      downloaded += 1;
      bytesDownloaded += buf.byteLength;
    } catch (err) {
      failed += 1;
      const errName = err instanceof Error ? err.name : 'Error';
      console.warn(`[sync-storage] Download error (${errName}) for ${item.path}`);
    }
  }

  if (prune && failed === 0) {
    for (const prevKey of Object.keys(previousObjects)) {
      if (remotePathSet.has(prevKey)) continue;
      try {
        const localPath = resolveSafeLocalPath(mirrorDir, prevKey);
        await fs.rm(localPath, { force: true });
        removed += 1;
      } catch {
        // Ignore unsafe legacy manifest entries during prune.
      }
    }
  } else if (!prune) {
    for (const [prevKey, prevSig] of Object.entries(previousObjects)) {
      if (!remotePathSet.has(prevKey)) {
        nextObjects[prevKey] = prevSig;
      }
    }
  }

  const updatedManifest = {
    version: 1,
    bucket,
    lastSyncedAt: new Date().toISOString(),
    objects: nextObjects,
  };
  await writeFileAtomic(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`);

  return {
    bucket,
    totalRemote: remoteObjects.length,
    downloaded,
    skipped,
    failed,
    removed,
    bytesDownloaded,
  };
}

async function runCli() {
  const prune = process.argv.includes('--prune');
  const supabaseUrl = process.env.SUPABASE_URL?.trim() ?? '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? '';
  const bucket = process.env.STORAGE_BUCKET?.trim() || 'chat-images';
  const mirrorDir = process.env.STORAGE_MIRROR_DIR?.trim() ?? '';
  const manifestPath = process.env.STORAGE_MANIFEST_PATH?.trim() ?? '';

  if (!supabaseUrl || !serviceRoleKey || !mirrorDir || !manifestPath) {
    console.error(
      '[sync-storage] Missing required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STORAGE_MIRROR_DIR, STORAGE_MANIFEST_PATH'
    );
    process.exitCode = 1;
    return;
  }

  const summary = await syncStorageBucket({
    supabaseUrl,
    serviceRoleKey,
    bucket,
    mirrorDir,
    manifestPath,
    prune,
  });

  console.log('[sync-storage] Done:', JSON.stringify(summary));
  if (summary.failed > 0) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : 'Unexpected sync error';
    console.error('[sync-storage] Fatal error:', msg);
    process.exitCode = 1;
  });
}
