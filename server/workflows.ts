/**
 * workflows.ts
 * Live + recent "dynamic workflow" runs (the Workflow orchestration tool).
 *
 * On disk (code root only, under projects/<proj>/<session>/):
 *   workflows/wf_<runId>.json           – FINAL run summary, written ONCE at completion
 *   workflows/scripts/<name>-wf_<id>.js – generated orchestration script
 *   subagents/workflows/wf_<runId>/
 *     journal.jsonl                     – INCREMENTAL log: {type:started|result,key,agentId}
 *     agent-<agentId>.jsonl             – per-subagent transcript (isSidechain)
 *     agent-<agentId>.meta.json         – {"agentType":"workflow-subagent"}
 *
 * Because the final journal only appears at completion, a *running* workflow is a
 * run dir with no (or non-"completed") final journal AND fresh file mtimes — so
 * liveness is decided by mtime windows, mirroring subagents-live.ts. 5s TTL cache, served up to 30s stale while it recomputes.
 */

import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { sharedWorkflowListing } from './file-list.ts';
import { projectNameOf, projectPathForFile } from './project-path.ts';
import { blendedRatePerMillion } from './pricing.ts';
import { readScriptInfo, matchCall, commonPrefixLen, stripBoilerplate } from './workflow-script.ts';
import { swrCache } from './swr-cache.ts';

// ── Public shapes (mirror src/types.ts) ──────────────────────────────────────

export type WorkflowAgentState = 'done' | 'running' | 'queued' | 'error' | 'stalled';

export interface WorkflowAgentInfo {
  agentId: string;
  label: string;
  phaseTitle: string;
  /** Subagent type the script asked for (`frontend-dev`, `code-reviewer`, …). */
  agentType: string;
  model: string;
  state: WorkflowAgentState;
  tokens: number;
  toolCalls: number;
  durationMs: number;
  startedAt: number;
  /** Spawn order within the run — rows are sorted by tokens, so this is the only trace of it. */
  index: number;
  attempt: number;
  /** How long the agent sat behind the concurrency cap before starting. */
  queuedMs: number;
  lastToolName?: string;
  lastToolSummary?: string;
}

/** How a run's cost was priced — `per-agent` is materially more accurate. */
export type WorkflowCostBasis = 'per-agent' | 'blended-run';

export interface WorkflowRun {
  runId: string;
  name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed' | 'unknown';
  isLive: boolean;
  startedAt: number;
  durationMs: number;
  lastActivity: number;
  phaseDone: number | null;
  phaseTotal: number | null;
  phases: { title: string; detail: string }[];
  agents: WorkflowAgentInfo[];
  agentCount: number;
  runningAgents: number;
  tokens: number;
  cost: number; // estimated equivalent-API cost
  costBasis: WorkflowCostBasis;
  toolCalls: number;
  defaultModel: string;
  project: string;
  resultStats?: Record<string, number | string>;
  logsTail?: string[];
}

export interface WorkflowsData {
  live: WorkflowRun[];
  recent: WorkflowRun[];
}

/** Path-free row safe to hand to the UI or a model. */
export interface WorkflowRunSummary {
  name: string;
  project: string;
  status: 'completed' | 'failed' | 'unknown';
  tokens: number;
  cost: number;
  costBasis: WorkflowCostBasis;
  agentCount: number;
  toolCalls: number;
  durationMs: number;
  startedAt: number;
  defaultModel: string;
}

/** All-time aggregate over every final workflow journal on disk. */
export interface WorkflowStats {
  totalRuns: number;
  completed: number;
  failed: number;
  successRate: number; // 0..1, completed / (completed + failed)
  totalTokens: number;
  totalAgents: number;
  avgDurationMs: number;
  topModel: string;
  estCostUsd: number; // rough blended equivalent-API estimate
  totalToolCalls: number;
  busiestDay: { day: number; count: number } | null; // day = local-midnight ms
  topRunsByCost: WorkflowRunSummary[]; // all-time, cost desc — `recent` only covers 90d/200 runs
  recentRuns: WorkflowRunSummary[]; // all-time, newest first — same rows, no full journal parse
}

/**
 * Price a run per-subagent when `agents` actually covers it, else fall back to one
 * blended rate for the whole run. `agents` is capped (RECENT_AGENT_CAP / LIVE_AGENT_PARSE),
 * so only trust the per-agent sum when the cap did not bite.
 */
export function computeRunCost(
  tokens: number,
  defaultModel: string,
  agents: WorkflowAgentInfo[],
): { cost: number; costBasis: WorkflowCostBasis } {
  const agentTokens = agents.reduce((s, a) => s + a.tokens, 0);
  if (agents.length > 0 && tokens > 0 && agentTokens >= tokens * 0.9) {
    let cost = 0;
    for (const a of agents) cost += (a.tokens / 1_000_000) * blendedRatePerMillion(a.model || defaultModel);
    return { cost, costBasis: 'per-agent' };
  }
  return { cost: (tokens / 1_000_000) * blendedRatePerMillion(defaultModel), costBasis: 'blended-run' };
}

// ── Tunables ─────────────────────────────────────────────────────────────────

const LIVE_WINDOW = 90_000; // run touched in last 90s → live
const RECENT_WINDOW = 90 * 24 * 3_600_000; // completed runs surfaced for 90 days
const MAX_RECENT = 200;
const STATS_TTL = 30_000; // all-time stats move slowly; don't recompute on the 4s list poll
const STATS_MAX_STALE = 120_000;
const MAX_JOURNAL = 8 * 1024 * 1024; // skip absurd final journals (the `script` field is large)
const MAX_AGENT_FILE = 50 * 1024 * 1024;
const LIVE_AGENT_PARSE = 24; // parse at most N newest agent transcripts per live run
const PROMPT_CAP = 24_000; // keep enough rendered prompt to match the script's templates
const LABEL_CAP = 120; // what actually reaches the UI
const SUMMARY_CAP = 140; // lastToolSummary on a list row — the panel shows the full result
const RECENT_AGENT_CAP = 40; // cap agents emitted per recent run (payload hygiene)
const TTL = 5_000; // not below the 4s list poll, or every second poll starts a walk
const MAX_STALE = 30_000; // must outlast TTL + the 4s poll + the slowest compute, or an active poll waits
const DISCOVER_TTL = 3_000; // below TTL, so a list rebuild never reuses the walk the previous rebuild made

const ALLOWED_STATES = new Set<WorkflowAgentState>(['done', 'running', 'queued', 'error', 'stalled']);

// ── Helpers (shared with subagents-live.ts conventions) ──────────────────────

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** The project a run belongs to: the session transcript's real cwd (project-path.ts), same as merge.ts uses — the lossy folder decode is only the fallback. */
async function projectOfFile(file: string): Promise<string> {
  return projectNameOf(await projectPathForFile(file));
}

function agentIdFromFileName(name: string): string | undefined {
  const m = name.match(/^agent-([a-z0-9]+)\.jsonl$/);
  return m ? m[1] : undefined;
}

/** Queue wait from a journal entry — never ship the raw timestamps, only the delta. */
export function queuedMs(a: { startedAt?: unknown; queuedAt?: unknown }): number {
  const wait = num(a.startedAt) - num(a.queuedAt);
  return num(a.queuedAt) > 0 && wait > 0 ? wait : 0;
}

export function coerceState(s: unknown): WorkflowAgentState {
  return typeof s === 'string' && ALLOWED_STATES.has(s as WorkflowAgentState)
    ? (s as WorkflowAgentState)
    : 'done';
}

interface RunDirFiles {
  journal?: { mtime: number; size: number };
  agents: { agentId: string; path: string; mtime: number; size: number }[];
}
interface DiscoveredDir {
  runId: string;
  dir: string; // .../subagents/workflows/wf_<id>
  sessionDir: string; // .../<session>
  files: RunDirFiles; // from the shared listing — no readdir/stat per run dir
}
interface DiscoveredJournal {
  runId: string;
  path: string; // .../workflows/wf_<id>.json
  mtime: number;
  size: number;
}

/** Final journals + run dirs (with their files) from the shared file listing — no walk of its own. */
async function discover(): Promise<{ dirs: DiscoveredDir[]; journals: DiscoveredJournal[] }> {
  const listing = await sharedWorkflowListing(DISCOVER_TTL);
  const byDir = new Map<string, RunDirFiles>();
  const dirs: DiscoveredDir[] = listing.runDirs.map((dir) => {
    const files: RunDirFiles = { agents: [] };
    byDir.set(dir, files);
    return { runId: basename(dir), dir, sessionDir: dirname(dirname(dirname(dir))), files };
  });
  for (const f of listing.files) {
    if (f.source !== 'code') continue;
    const files = byDir.get(dirname(f.path));
    if (!files) continue;
    const name = basename(f.path);
    if (name === 'journal.jsonl') files.journal = { mtime: f.mtimeMs, size: f.size };
    else {
      const agentId = agentIdFromFileName(name);
      if (agentId) files.agents.push({ agentId, path: f.path, mtime: f.mtimeMs, size: f.size });
    }
  }
  const live = new Set(dirs.map((d) => join(d.dir, 'journal.jsonl')));
  for (const p of journalMemo.keys()) if (!live.has(p)) journalMemo.delete(p);
  const journals = listing.journals.map((j) => ({
    runId: basename(j.path, '.json'),
    path: j.path,
    mtime: j.mtimeMs,
    size: j.size,
  }));
  return { dirs, journals };
}

/**
 * Resolve a runId to its on-disk locations. Callers must never build these paths
 * from a request param — `discover()` only ever returns dirs it actually walked.
 */
export async function locateRun(
  runId: string,
): Promise<{ dir: string; sessionDir: string; journalPath: string | null } | null> {
  const { dirs, journals } = await discoverShared();
  const d = dirs.find((x) => x.runId === runId);
  if (!d) return null;
  return { dir: d.dir, sessionDir: d.sessionDir, journalPath: journals.find((j) => j.runId === runId)?.path ?? null };
}

interface JournalKeys {
  startedKeys: Set<string>;
  resultKeys: Set<string>;
  /** agentIds the journal already logged a `result` for — exact, unlike mtime freshness. */
  doneAgentIds: Set<string>;
}

interface DirProbe extends JournalKeys {
  journalMtime: number;
  newestAgentMtime: number;
  /** Newest journal/agent mtime — the run dir's own mtime is not listed, and a new file always carries its own. */
  newestMtime: number;
  agentFiles: RunDirFiles['agents'];
}

const MAX_RUN_JOURNAL = 5 * 1024 * 1024;

// Split on '\n', never readline: it also breaks on U+2028/U+2029, which are legal inside JSON strings.
export function parseJournalKeys(text: string): JournalKeys {
  const keys: JournalKeys = { startedKeys: new Set(), resultKeys: new Set(), doneAgentIds: new Set() };
  for (const line of text.split('\n')) {
    if (line.length < 2) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === 'started' && typeof obj.key === 'string') keys.startedKeys.add(obj.key);
    else if (obj?.type === 'result' && typeof obj.key === 'string') {
      keys.resultKeys.add(obj.key);
      if (typeof obj.agentId === 'string') keys.doneAgentIds.add(obj.agentId);
    }
  }
  return keys;
}

const journalMemo = new Map<string, { mtime: number; size: number; keys: JournalKeys }>();

/** Started/result keys of a run's `journal.jsonl`, re-read only when its (mtime, size) changed. */
async function readJournalKeys(path: string, mtime: number, size: number): Promise<JournalKeys> {
  const hit = journalMemo.get(path);
  if (hit && hit.mtime === mtime && hit.size === size) return hit.keys;
  let keys: JournalKeys = { startedKeys: new Set(), resultKeys: new Set(), doneAgentIds: new Set() };
  try {
    if (size <= MAX_RUN_JOURNAL) keys = parseJournalKeys(await readFile(path, 'utf8'));
    journalMemo.set(path, { mtime, size, keys });
  } catch {
    /* no journal */
  }
  return keys;
}

/** Mtimes and agent files straight from the listing; the journal keys are loaded separately, only for runs that need them. */
function probeFromListing(d: DiscoveredDir): DirProbe {
  const journalMtime = d.files.journal?.mtime ?? 0;
  const newestAgentMtime = d.files.agents.reduce((m, a) => Math.max(m, a.mtime), 0);
  return {
    journalMtime,
    newestAgentMtime,
    newestMtime: Math.max(journalMtime, newestAgentMtime),
    agentFiles: d.files.agents,
    startedKeys: new Set(),
    resultKeys: new Set(),
    doneAgentIds: new Set(),
  };
}

async function fillJournalKeys(probe: DirProbe, d: DiscoveredDir): Promise<void> {
  if (!d.files.journal) return;
  const keys = await readJournalKeys(join(d.dir, 'journal.jsonl'), d.files.journal.mtime, d.files.journal.size);
  probe.startedKeys = keys.startedKeys;
  probe.resultKeys = keys.resultKeys;
  probe.doneAgentIds = keys.doneAgentIds;
}

export async function probeRunDir(d: DiscoveredDir): Promise<DirProbe> {
  const probe = probeFromListing(d);
  await fillJournalKeys(probe, d);
  return probe;
}

interface AgentParse {
  effectiveTokens: number;
  model: string;
  firstTs: number;
  lastTs: number;
  /** Rendered prompt, kept long enough to match against the script's templates. */
  firstUserText: string;
}

async function parseAgentFile(path: string): Promise<AgentParse> {
  const out: AgentParse = { effectiveTokens: 0, model: 'inherit', firstTs: Infinity, lastTs: 0, firstUserText: '' };
  try {
    const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line || line.length < 2) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(obj.timestamp ?? '');
      if (!Number.isNaN(ts)) {
        if (ts < out.firstTs) out.firstTs = ts;
        if (ts > out.lastTs) out.lastTs = ts;
      }
      if (!out.firstUserText && obj.type === 'user' && obj.message) {
        const c = obj.message.content;
        if (typeof c === 'string') out.firstUserText = c.slice(0, PROMPT_CAP);
        else if (Array.isArray(c)) {
          for (const b of c) {
            if (b?.type === 'text' && typeof b.text === 'string') {
              out.firstUserText = b.text.slice(0, PROMPT_CAP);
              break;
            }
          }
        }
      }
      if (obj.type === 'assistant' && obj.message?.usage) {
        const u = obj.message.usage;
        out.effectiveTokens += num(u.input_tokens) + num(u.output_tokens) + num(u.cache_creation_input_tokens);
        if (obj.message.model && obj.message.model !== '<synthetic>') out.model = obj.message.model;
      }
    }
  } catch {
    /* unreadable */
  }
  if (out.firstTs === Infinity) out.firstTs = 0;
  return out;
}

function scriptForRun(sessionDir: string, runId: string): Promise<{ name: string; path: string } | null> {
  const scriptsDir = join(sessionDir, 'workflows', 'scripts');
  return readdir(scriptsDir)
    .then((files) => {
      // Prefer the exact `-<runId>.js` suffix across all files before the loose
      // substring fallback, so runId `wf_12` can't match `…-wf_123.js`.
      const hit = files.find((f) => f.endsWith(`-${runId}.js`)) ?? files.find((f) => f.includes(runId));
      if (!hit) return null;
      return { name: hit.replace(`-${runId}.js`, '').replace(/\.js$/, ''), path: join(scriptsDir, hit) };
    })
    .catch(() => null);
}

/** Read `agent-<id>.meta.json` — the only per-agent sidecar a live run writes. */
async function readAgentMeta(dir: string, agentId: string): Promise<{ agentType: string; model: string }> {
  try {
    const raw = JSON.parse(await readFile(join(dir, `agent-${agentId}.meta.json`), 'utf8'));
    return {
      agentType: typeof raw?.agentType === 'string' ? raw.agentType : '',
      model: typeof raw?.model === 'string' ? raw.model : '',
    };
  } catch {
    return { agentType: '', model: '' };
  }
}

async function buildLiveRun(d: DiscoveredDir, probe: DirProbe): Promise<WorkflowRun> {
  const newest = probe.newestMtime;
  const project = await projectOfFile(d.dir);

  // Parse only the newest few agent transcripts to bound cost on 100-agent runs.
  const sorted = [...probe.agentFiles].sort((a, b) => b.mtime - a.mtime);
  const toParse = sorted.filter((f) => f.size <= MAX_AGENT_FILE).slice(0, LIVE_AGENT_PARSE);
  const parsed = await Promise.all(toParse.map((f) => parseAgentFile(f.path)));
  const metas = await Promise.all(toParse.map((f) => readAgentMeta(d.dir, f.agentId)));

  // The generated script is the only on-disk source of phases + labels while a run
  // is in flight — the final journal that carries them isn't written until it ends.
  const script = await scriptForRun(d.sessionDir, d.runId);
  const info = script ? await readScriptInfo(script.path) : null;

  // Agents whose script label is dynamic (`fix:${g.scope}`) fall back to their prompt,
  // which usually opens with a shared `${COMMON}` preamble. Strip it two ways: the
  // script's own resolved const blocks, then whatever prefix the prompts still share.
  const prompts = parsed.map((p) => stripBoilerplate(p.firstUserText, info?.boilerplate ?? []).trim());
  const preamble = commonPrefixLen(prompts);

  const agents: WorkflowAgentInfo[] = toParse.map((f, i) => {
    const p = parsed[i];
    const meta = metas[i];
    const call = info ? matchCall(p.firstUserText, info.calls) : null;
    const own = prompts[i].slice(preamble);
    const firstLine = own.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
    const isFresh = Date.now() - f.mtime < LIVE_WINDOW;
    const model = p.model !== 'inherit' ? p.model : call?.model || meta.model || 'inherit';
    return {
      agentId: f.agentId,
      label: (call?.label || firstLine || call?.agentType || meta.agentType || 'agent').slice(0, LABEL_CAP),
      phaseTitle: call?.phase ?? '',
      agentType: meta.agentType || call?.agentType || '',
      model,
      state: probe.doneAgentIds.has(f.agentId) ? 'done' : isFresh ? 'running' : 'stalled',
      tokens: p.effectiveTokens,
      toolCalls: 0, // not parsed for live agents (cost bound)
      durationMs: p.lastTs && p.firstTs ? Math.max(0, p.lastTs - p.firstTs) : 0,
      startedAt: p.firstTs || f.mtime,
      // A live run's queue wait / retry count / spawn order only land in the final journal.
      index: 0,
      attempt: 1,
      queuedMs: 0,
    };
  });

  const agentCount = Math.max(probe.startedKeys.size, probe.agentFiles.length);
  const runningAgents = Math.max(0, probe.startedKeys.size - probe.resultKeys.size);
  const earliestStart = agents.reduce((min, a) => (a.startedAt > 0 ? Math.min(min, a.startedAt) : min), Infinity);
  const startedAt = earliestStart === Infinity ? probe.newestMtime : earliestStart;
  const tokens = agents.reduce((s, a) => s + a.tokens, 0);
  const name = info?.name || script?.name || '(workflow)';
  const defaultModel =
    agents.find((a) => a.model && a.model !== 'inherit' && a.model !== 'unknown')?.model ?? 'inherit';

  agents.sort((a, b) => b.tokens - a.tokens);

  return {
    runId: d.runId,
    name,
    summary: info?.description ?? '',
    status: 'running',
    isLive: true,
    startedAt,
    durationMs: Math.max(0, Date.now() - startedAt),
    lastActivity: newest,
    phaseDone: null, // planned per-phase agent counts aren't knowable mid-run
    phaseTotal: info?.phases.length || null,
    phases: info?.phases ?? [],
    agents,
    agentCount,
    runningAgents,
    tokens,
    ...computeRunCost(tokens, defaultModel, agents),
    toolCalls: 0, // not tracked incrementally for live runs
    defaultModel,
    project,
  };
}

function extractStats(result: any): Record<string, number | string> | undefined {
  const stats = result?.stats;
  if (!stats || typeof stats !== 'object') return undefined;
  const out: Record<string, number | string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(stats)) {
    if (n >= 12) break;
    if (typeof v === 'number' || typeof v === 'string') {
      out[k] = v;
      n++;
    }
  }
  return n > 0 ? out : undefined;
}

// Final journals are write-once, so a full parse can be memoized by (path, mtime).
// This keeps the wider 90-day / 200-run scan cheap on the 4s poll: only *new*
// journals are re-parsed; everything else returns from cache.
const runCache = new Map<string, { mtime: number; run: WorkflowRun | null }>();

async function parseFinalJournal(j: DiscoveredJournal): Promise<WorkflowRun | null> {
  const cached = runCache.get(j.path);
  if (cached && cached.mtime === j.mtime) return cached.run;
  const run = await parseFinalJournalUncached(j);
  runCache.set(j.path, { mtime: j.mtime, run });
  return run;
}

async function parseFinalJournalUncached(j: DiscoveredJournal): Promise<WorkflowRun | null> {
  const project = await projectOfFile(j.path);
  if (j.size > MAX_JOURNAL) {
    return {
      runId: j.runId,
      name: j.runId,
      summary: '',
      status: 'unknown',
      isLive: false,
      startedAt: j.mtime,
      durationMs: 0,
      lastActivity: j.mtime,
      phaseDone: null,
      phaseTotal: null,
      phases: [],
      agents: [],
      agentCount: 0,
      runningAgents: 0,
      tokens: 0,
      cost: 0,
      costBasis: 'blended-run',
      toolCalls: 0,
      defaultModel: 'inherit',
      project,
    };
  }

  let o: any;
  try {
    o = JSON.parse(await readFile(j.path, 'utf8'));
  } catch {
    return null;
  }
  delete o.script; // large, unused

  const wp: any[] = Array.isArray(o.workflowProgress) ? o.workflowProgress : [];
  const agentEntries = wp.filter((x) => x?.type === 'workflow_agent');
  const phaseIndexes = new Set<number>();
  for (const a of agentEntries) if (typeof a.phaseIndex === 'number') phaseIndexes.add(a.phaseIndex);

  const phaseTotal = Array.isArray(o.phases) ? o.phases.length : null;
  const status: WorkflowRun['status'] =
    o.status === 'completed' ? 'completed' : o.status ? 'failed' : 'unknown';

  const agents: WorkflowAgentInfo[] = agentEntries
    .slice()
    .sort((a, b) => num(b.tokens) - num(a.tokens))
    .slice(0, RECENT_AGENT_CAP)
    .map((a) => ({
      agentId: String(a.agentId ?? ''),
      label: String(a.label ?? 'agent').slice(0, LABEL_CAP),
      phaseTitle: String(a.phaseTitle ?? ''),
      agentType: String(a.agentType ?? ''),
      model: String(a.model ?? 'inherit'),
      state: coerceState(a.state),
      tokens: num(a.tokens),
      toolCalls: num(a.toolCalls),
      durationMs: num(a.durationMs),
      startedAt: num(a.startedAt),
      index: num(a.index),
      attempt: Math.max(1, num(a.attempt)),
      queuedMs: queuedMs(a),
      lastToolName: typeof a.lastToolName === 'string' ? a.lastToolName : undefined,
      lastToolSummary:
        typeof a.lastToolSummary === 'string' ? a.lastToolSummary.slice(0, SUMMARY_CAP) : undefined,
    }));

  const tokens =
    num(o.totalTokens) > 0 ? num(o.totalTokens) : agentEntries.reduce((s, a) => s + num(a.tokens), 0);
  const defaultModel = String(o.defaultModel || 'inherit');
  const lastActivity = Date.parse(o.timestamp) || j.mtime;
  const logs: string[] = Array.isArray(o.logs) ? o.logs.filter((l: any) => typeof l === 'string') : [];

  return {
    runId: String(o.runId ?? j.runId),
    name: String(o.workflowName || basename(o.scriptPath || '').replace(`-${j.runId}.js`, '') || j.runId),
    summary: String(o.summary ?? ''),
    status,
    isLive: false,
    startedAt: num(o.startTime) || lastActivity,
    durationMs: num(o.durationMs),
    lastActivity,
    phaseDone: phaseTotal != null ? Math.min(phaseTotal, phaseIndexes.size || phaseTotal) : null,
    phaseTotal,
    phases: Array.isArray(o.phases)
      ? o.phases.map((p: any) => ({ title: String(p?.title ?? ''), detail: String(p?.detail ?? '') }))
      : [],
    agents,
    agentCount: num(o.agentCount) || agentEntries.length,
    runningAgents: 0,
    tokens,
    ...computeRunCost(tokens, defaultModel, agents),
    toolCalls: num(o.totalToolCalls) || agentEntries.reduce((s, a) => s + num(a.toolCalls), 0),
    defaultModel,
    project,
    resultStats: extractStats(o.result),
    logsTail: logs.slice(-8),
  };
}

// ── Compute + cache ──────────────────────────────────────────────────────────

async function computeWorkflows(): Promise<WorkflowsData> {
  const now = Date.now();
  const { dirs, journals } = await discoverShared();
  const journalByRunId = new Map(journals.map((j) => [j.runId, j]));

  const live: WorkflowRun[] = [];
  const recentByRunId = new Map<string, WorkflowRun>();
  const liveRunIds = new Set<string>();

  for (const d of dirs) {
    const probe = probeFromListing(d);
    const final = journalByRunId.get(d.runId);
    const isLive = now - probe.newestMtime < LIVE_WINDOW && (!final || (await peekSummary(final)).status !== 'completed');
    if (isLive) {
      await fillJournalKeys(probe, d);
      live.push(await buildLiveRun(d, probe));
      liveRunIds.add(d.runId);
    } else if (final) {
      const run = await parseFinalJournal(final);
      if (run) recentByRunId.set(d.runId, run);
    }
  }

  for (const j of journals) {
    if (liveRunIds.has(j.runId) || recentByRunId.has(j.runId)) continue;
    const run = await parseFinalJournal(j);
    if (run) recentByRunId.set(j.runId, run);
  }

  const recent = [...recentByRunId.values()]
    .filter((r) => now - r.lastActivity < RECENT_WINDOW)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, MAX_RECENT);

  live.sort((a, b) => a.startedAt - b.startedAt);
  return { live, recent };
}

// Scalar summary of a final journal — feeds both the liveness gate (status) and
// the all-time stats aggregate. Memoized by (path, mtime); journals are write-once
// so the cache is effectively permanent after first warm-up.
interface JournalSummary {
  name: string;
  project: string;
  status: 'completed' | 'failed' | 'unknown';
  startedAt: number;
  durationMs: number;
  tokens: number;
  toolCalls: number;
  agentCount: number;
  defaultModel: string;
}

const summaryCache = new Map<string, { mtime: number; summary: JournalSummary }>();

async function peekSummary(j: DiscoveredJournal): Promise<JournalSummary> {
  const cached = summaryCache.get(j.path);
  if (cached && cached.mtime === j.mtime) return cached.summary;
  const project = await projectOfFile(j.path);
  let summary: JournalSummary = {
    name: j.runId,
    project,
    status: 'unknown',
    startedAt: j.mtime,
    durationMs: 0,
    tokens: 0,
    toolCalls: 0,
    agentCount: 0,
    defaultModel: 'inherit',
  };
  try {
    if (j.size <= MAX_JOURNAL) {
      const o = JSON.parse(await readFile(j.path, 'utf8'));
      const wp: any[] = Array.isArray(o.workflowProgress) ? o.workflowProgress : [];
      const agentEntries = wp.filter((x) => x?.type === 'workflow_agent');
      const lastActivity = Date.parse(o.timestamp) || j.mtime;
      summary = {
        name: String(o.workflowName || basename(o.scriptPath || '').replace(`-${j.runId}.js`, '') || j.runId),
        project,
        status: o.status === 'completed' ? 'completed' : o.status ? 'failed' : 'unknown',
        startedAt: num(o.startTime) || lastActivity,
        durationMs: num(o.durationMs),
        tokens: num(o.totalTokens) > 0 ? num(o.totalTokens) : agentEntries.reduce((s, a) => s + num(a.tokens), 0),
        toolCalls: num(o.totalToolCalls) || agentEntries.reduce((s, a) => s + num(a.toolCalls), 0),
        agentCount: num(o.agentCount) || agentEntries.length,
        defaultModel: String(o.defaultModel || 'inherit'),
      };
    }
  } catch {
    /* ignore */
  }
  summaryCache.set(j.path, { mtime: j.mtime, summary });
  return summary;
}

function startOfDay(ts: number): number {
  if (!ts) return 0;
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

async function computeWorkflowStats(): Promise<WorkflowStats> {
  const { journals } = await discoverShared();
  const summaries = await Promise.all(journals.map((j) => peekSummary(j)));

  let completed = 0;
  let failed = 0;
  let totalTokens = 0;
  let totalAgents = 0;
  let totalToolCalls = 0;
  let durSum = 0;
  let durCount = 0;
  let estCostUsd = 0;
  const modelFreq = new Map<string, number>();
  const dayFreq = new Map<number, number>();
  const rows: WorkflowRunSummary[] = [];

  for (const s of summaries) {
    if (s.status === 'completed') completed++;
    else if (s.status === 'failed') failed++;
    totalTokens += s.tokens;
    totalAgents += s.agentCount;
    totalToolCalls += s.toolCalls;
    if (s.durationMs > 0) {
      durSum += s.durationMs;
      durCount++;
    }
    // The summary carries no per-agent models, so every all-time row is necessarily
    // priced `blended-run`. Route it through computeRunCost so the scalar total and
    // the rows can never drift apart.
    const { cost, costBasis } = computeRunCost(s.tokens, s.defaultModel, []);
    estCostUsd += cost;
    rows.push({
      name: s.name,
      project: s.project,
      status: s.status,
      tokens: s.tokens,
      cost,
      costBasis,
      agentCount: s.agentCount,
      toolCalls: s.toolCalls,
      durationMs: s.durationMs,
      startedAt: s.startedAt,
      defaultModel: s.defaultModel,
    });
    if (s.defaultModel && s.defaultModel !== 'inherit') {
      modelFreq.set(s.defaultModel, (modelFreq.get(s.defaultModel) ?? 0) + 1);
    }
    const day = startOfDay(s.startedAt);
    if (day > 0) dayFreq.set(day, (dayFreq.get(day) ?? 0) + 1);
  }

  let topModel = 'inherit';
  let topFreq = 0;
  for (const [m, f] of modelFreq) if (f > topFreq) ((topFreq = f), (topModel = m));

  let busiestDay: { day: number; count: number } | null = null;
  for (const [day, count] of dayFreq) if (!busiestDay || count > busiestDay.count) busiestDay = { day, count };

  return {
    totalRuns: journals.length,
    completed,
    failed,
    successRate: completed + failed > 0 ? completed / (completed + failed) : 0,
    totalTokens,
    totalAgents,
    avgDurationMs: durCount > 0 ? Math.round(durSum / durCount) : 0,
    topModel,
    estCostUsd,
    totalToolCalls,
    busiestDay,
    recentRuns: [...rows].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10),
    topRunsByCost: rows.sort((a, b) => b.cost - a.cost).slice(0, 10),
  };
}

const logRefreshError = (e: unknown) => console.error('[workflows] refresh failed:', e);

// ttl === maxStale: the list, the stats and locateRun share a walk that is running or just finished, never a stale one.
const discoverShared = swrCache({
  ttlMs: DISCOVER_TTL,
  maxStaleMs: DISCOVER_TTL,
  build: discover,
  onError: logRefreshError,
});

const statsCache = swrCache({
  ttlMs: STATS_TTL,
  maxStaleMs: STATS_MAX_STALE,
  build: computeWorkflowStats,
  onError: logRefreshError,
});

export function getWorkflowStats(): Promise<WorkflowStats> {
  return statsCache();
}

const workflowsCache = swrCache({
  ttlMs: TTL,
  maxStaleMs: MAX_STALE,
  build: computeWorkflows,
  onError: logRefreshError,
});

export function getWorkflows(): Promise<WorkflowsData> {
  return workflowsCache();
}
