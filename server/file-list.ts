import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { keepScanFile, scanRoots, type UsageSource } from './scan.ts';
import { runPool, type ScannedFile } from './scan-pass.ts';

/** A file whose last known mtime is this recent is re-stat'ed on every pass. */
export const HOT_MS = 6 * 3_600_000;
/** Cold files reuse their remembered stat for at most this long. */
export const FULL_STAT_MS = 60_000;

const STAT_CONCURRENCY = 32;

export interface KnownStat {
  mtimeMs: number;
  size: number;
}

/** Whether a listed path must be stat'ed this pass: unseen, hot, or the periodic full sweep is due. */
export function needsStat(known: KnownStat | undefined, now: number, fullSweep: boolean): boolean {
  return fullSweep || !known || now - known.mtimeMs < HOT_MS;
}

/** Cowork `.claude` dirs hold mostly non-transcript state; below one (outside `.claude/projects`) only `projects` can contain kept files. */
export function shouldDescend(dir: string, childName: string, source: UsageSource): boolean {
  if (source !== 'cowork') return true;
  const segs = dir.split(/[\\/]/);
  if (segs[segs.length - 1] !== '.claude') return true;
  for (let i = 0; i < segs.length - 1; i++) if (segs[i] === '.claude' && segs[i + 1] === 'projects') return true;
  return childName === 'projects';
}

// Cheap on the host (~0.06 s for 2,608 files) but ~1 ms per file op through the Docker bind mount, where it dominates.
async function walk(dir: string, source: UsageSource, acc: string[]): Promise<void> {
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    dirents.map(async (d) => {
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        if (shouldDescend(dir, d.name, source)) await walk(full, source, acc);
      } else if (d.isFile() && d.name.endsWith('.jsonl') && keepScanFile(full, source)) acc.push(full);
    })
  );
}

let known = new Map<string, KnownStat>();
let lastFullStat = 0;
let lastList: { at: number; files: ScannedFile[] } | null = null;
let inflight: Promise<ScannedFile[]> | null = null;

async function listPass(): Promise<ScannedFile[]> {
  const now = Date.now();
  const fullSweep = now - lastFullStat >= FULL_STAT_MS;
  const out: ScannedFile[] = [];
  for (const root of scanRoots()) {
    const paths: string[] = [];
    await walk(root.dir, root.source, paths);
    // Sort within a root so merge order (which decides "first file wins" fields) is stable across runs and machines.
    paths.sort();
    for (const p of paths) out.push({ path: p, source: root.source, mtimeMs: 0, size: 0 });
  }
  const toStat: ScannedFile[] = [];
  for (const f of out) {
    const k = known.get(f.path);
    if (needsStat(k, now, fullSweep)) toStat.push(f);
    else {
      f.mtimeMs = k!.mtimeMs;
      f.size = k!.size;
    }
  }
  await runPool(toStat, STAT_CONCURRENCY, async (f) => {
    try {
      const s = await stat(f.path);
      f.mtimeMs = s.mtimeMs;
      f.size = s.size;
    } catch {
      f.mtimeMs = -1;
      f.size = -1;
    }
  });
  const files = out.filter((f) => f.size >= 0);
  known = new Map(files.map((f) => [f.path, { mtimeMs: f.mtimeMs, size: f.size }]));
  if (fullSweep) lastFullStat = now;
  return files;
}

/** One walk at a time, shared by every caller; a list completed less than `maxAgeMs` ago is returned as is. Always complete, never partial. */
export function sharedFileList(maxAgeMs: number): Promise<ScannedFile[]> {
  if (lastList && Date.now() - lastList.at < maxAgeMs) return Promise.resolve(lastList.files);
  inflight ??= listPass()
    .then((files) => {
      lastList = { at: Date.now(), files };
      return files;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Every scanned jsonl file with its stat metadata, sorted per root; joins a pass already running but never reuses a finished one. */
export function listScannedFiles(): Promise<ScannedFile[]> {
  return sharedFileList(0);
}
