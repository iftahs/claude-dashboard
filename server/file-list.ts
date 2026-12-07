import { readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { keepScanFile, scanRoots, type UsageSource } from './scan.ts';
import { runPool, type ScannedFile } from './scan-pass.ts';

/** A file whose last known mtime is this recent is re-stat'ed on every pass. */
export const HOT_MS = 6 * 3_600_000;
/** Cold files reuse their remembered stat, and cold directories their remembered entries, for at most this long. */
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

export interface WorkflowJournalFile {
  path: string;
  mtimeMs: number;
  size: number;
}

export interface WorkflowListing {
  files: ScannedFile[];
  /** Final run summaries: `<projects>/<proj>/<session>/workflows/wf_*.json`. */
  journals: WorkflowJournalFile[];
  /** Run dirs: `<projects>/<proj>/<session>/subagents/workflows/wf_*`. */
  runDirs: string[];
}

interface WalkAcc {
  jsonl: string[];
  journals: string[];
  runDirs: string[];
}

/** Which workflow artefact a dirent is, from its dir's path below the code root (`[proj, session, ...]`). */
export function workflowKind(rel: string[], name: string, isDir: boolean): 'journal' | 'runDir' | null {
  if (isDir) return rel.length === 4 && rel[2] === 'subagents' && rel[3] === 'workflows' && /^wf_/.test(name) ? 'runDir' : null;
  return rel.length === 3 && rel[2] === 'workflows' && /^wf_.+\.json$/.test(name) ? 'journal' : null;
}

interface DirEntries {
  subdirs: string[];
  jsonl: string[];
  journals: string[];
  runDirs: string[];
}

/** A directory is read again when it is a scan root, unseen, or holds a recently modified file somewhere below it; otherwise its remembered entries stand until the next full pass. */
export function needsReaddir(dir: string, isRoot: boolean, cached: boolean, hot: ReadonlySet<string>, fullPass: boolean): boolean {
  return fullPass || isRoot || !cached || hot.has(dir);
}

/** Every directory from each hot file up to (and excluding) its scan root. */
export function hotDirsOf(files: Iterable<{ path: string; mtimeMs: number }>, roots: ReadonlySet<string>, now: number): Set<string> {
  const out = new Set<string>();
  for (const f of files) {
    if (now - f.mtimeMs >= HOT_MS) continue;
    for (let d = dirname(f.path); !roots.has(d) && !out.has(d); ) {
      out.add(d);
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return out;
}

let dirCache = new Map<string, DirEntries>();
let hotDirs = new Set<string>();

// Cheap on the host (~0.06 s for 2,608 files) but 1-2 ms per file op through the Docker bind mount, where a full walk alone is seconds.
async function walk(
  dir: string, source: UsageSource, acc: WalkAcc, rel: string[], fullPass: boolean, next: Map<string, DirEntries>, isRoot = false,
): Promise<void> {
  let entries = dirCache.get(dir);
  if (needsReaddir(dir, isRoot, entries !== undefined, hotDirs, fullPass)) {
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries = { subdirs: [], jsonl: [], journals: [], runDirs: [] };
    for (const d of dirents) {
      const full = join(dir, d.name);
      const isDir = d.isDirectory();
      const kind = source === 'code' ? workflowKind(rel, d.name, isDir) : null;
      if (isDir) {
        if (kind === 'runDir') entries.runDirs.push(full);
        if (shouldDescend(dir, d.name, source)) entries.subdirs.push(d.name);
      } else if (kind === 'journal' && d.isFile()) entries.journals.push(full);
      else if (d.isFile() && d.name.endsWith('.jsonl') && keepScanFile(full, source)) entries.jsonl.push(full);
    }
  }
  next.set(dir, entries!);
  acc.jsonl.push(...entries!.jsonl);
  acc.journals.push(...entries!.journals);
  acc.runDirs.push(...entries!.runDirs);
  await Promise.all(
    entries!.subdirs.map((name) => walk(join(dir, name), source, acc, source === 'code' ? [...rel, name] : rel, fullPass, next))
  );
}

let known = new Map<string, KnownStat>();
let knownJournals = new Map<string, KnownStat>();
let lastFullStat = 0;
let lastList: { at: number; listing: WorkflowListing } | null = null;
let inflight: Promise<WorkflowListing> | null = null;

async function statTiered<T extends KnownStat>(
  items: T[],
  pathOf: (t: T) => string,
  knownMap: Map<string, KnownStat>,
  now: number,
  fullSweep: boolean
): Promise<T[]> {
  const toStat: T[] = [];
  for (const f of items) {
    const k = knownMap.get(pathOf(f));
    if (needsStat(k, now, fullSweep)) toStat.push(f);
    else {
      f.mtimeMs = k!.mtimeMs;
      f.size = k!.size;
    }
  }
  await runPool(toStat, STAT_CONCURRENCY, async (f) => {
    try {
      const s = await stat(pathOf(f));
      f.mtimeMs = s.mtimeMs;
      f.size = s.size;
    } catch {
      f.mtimeMs = -1;
      f.size = -1;
    }
  });
  return items.filter((f) => f.size >= 0);
}

async function listPass(): Promise<WorkflowListing> {
  const now = Date.now();
  const fullSweep = now - lastFullStat >= FULL_STAT_MS;
  const out: ScannedFile[] = [];
  const journalOut: WorkflowJournalFile[] = [];
  const runDirs: string[] = [];
  const roots = scanRoots();
  const nextDirs = new Map<string, DirEntries>();
  for (const root of roots) {
    const acc: WalkAcc = { jsonl: [], journals: [], runDirs: [] };
    await walk(root.dir, root.source, acc, [], fullSweep, nextDirs, true);
    // Sort within a root so merge order (which decides "first file wins" fields) is stable across runs and machines.
    acc.jsonl.sort();
    for (const p of acc.jsonl) out.push({ path: p, source: root.source, mtimeMs: 0, size: 0 });
    for (const p of acc.journals.sort()) journalOut.push({ path: p, mtimeMs: 0, size: 0 });
    runDirs.push(...acc.runDirs.sort());
  }
  const files = await statTiered(out, (f) => f.path, known, now, fullSweep);
  const journals = await statTiered(journalOut, (j) => j.path, knownJournals, now, fullSweep);
  known = new Map(files.map((f) => [f.path, { mtimeMs: f.mtimeMs, size: f.size }]));
  knownJournals = new Map(journals.map((j) => [j.path, { mtimeMs: j.mtimeMs, size: j.size }]));
  dirCache = nextDirs;
  hotDirs = hotDirsOf([...files, ...journals], new Set(roots.map((r) => r.dir)), now);
  if (fullSweep) lastFullStat = now;
  return { files, journals, runDirs };
}

/** One walk at a time, shared by every caller; a listing completed less than `maxAgeMs` ago is returned as is. Always complete, never partial. */
export function sharedWorkflowListing(maxAgeMs: number): Promise<WorkflowListing> {
  if (lastList && Date.now() - lastList.at < maxAgeMs) return Promise.resolve(lastList.listing);
  inflight ??= listPass()
    .then((listing) => {
      lastList = { at: Date.now(), listing };
      return listing;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** The transcript list of the shared walk (`sharedWorkflowListing` without the workflow extras). */
export async function sharedFileList(maxAgeMs: number): Promise<ScannedFile[]> {
  return (await sharedWorkflowListing(maxAgeMs)).files;
}

/** Makes the next pass read every directory and stat every file (an explicit invalidation must not wait out the cold-entry window). */
export function forceFullListing(): void {
  lastFullStat = 0;
}

/** Every scanned jsonl file with its stat metadata, sorted per root; joins a pass already running but never reuses a finished one. */
export function listScannedFiles(): Promise<ScannedFile[]> {
  return sharedFileList(0);
}
