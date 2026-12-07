import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP = mkdtempSync(join(tmpdir(), 'dash-workflows-'));
process.env.CLAUDE_DIR = TMP;
process.env.COWORK_DIR = join(TMP, 'no-cowork');
process.env.CODEX_DIR = join(TMP, 'no-codex');
after(() => rmSync(TMP, { recursive: true, force: true }));

const PROJECTS = join(TMP, 'projects');
const SESSION = join(PROJECTS, 'C--demo', '11111111-2222-3333-4444-555555555555');
const RUN = 'wf_synthetic1';

mkdirSync(join(SESSION, 'workflows'), { recursive: true });
mkdirSync(join(SESSION, 'subagents', 'workflows', RUN), { recursive: true });
writeFileSync(join(SESSION, 'workflows', `${RUN}.json`), JSON.stringify({
  runId: RUN, workflowName: 'synthetic', status: 'completed', startTime: Date.UTC(2026, 8, 1), durationMs: 1000,
  totalTokens: 1200, agentCount: 1, defaultModel: 'claude-sonnet-4-6', phases: [],
  workflowProgress: [{ type: 'workflow_agent', agentId: 'a1', tokens: 1200, state: 'done' }],
}));
writeFileSync(join(SESSION, 'subagents', 'workflows', RUN, 'journal.jsonl'), '');

// Counts discovery walks: each one lists the projects root exactly once.
let walks = 0;
const realReaddir = fsp.readdir;
(fsp as { readdir: unknown }).readdir = (path: unknown, ...rest: unknown[]) => {
  if (path === PROJECTS) walks++;
  return (realReaddir as (...a: unknown[]) => unknown)(path, ...rest);
};
syncBuiltinESMExports();
after(() => {
  (fsp as { readdir: unknown }).readdir = realReaddir;
  syncBuiltinESMExports();
});

const { getWorkflows, getWorkflowStats, locateRun, probeRunDir, parseJournalKeys } = await import('./workflows.ts');

test('the list, the stats and a run lookup landing together share one discovery walk', async () => {
  const [list, stats, located] = await Promise.all([getWorkflows(), getWorkflowStats(), locateRun(RUN)]);
  assert.equal(walks, 1);
  assert.deepEqual(list.recent.map((r) => r.runId), [RUN]);
  assert.equal(stats.totalRuns, 1);
  assert.equal(located?.dir, join(SESSION, 'subagents', 'workflows', RUN));
  assert.equal(located?.journalPath, join(SESSION, 'workflows', `${RUN}.json`));
});

test('a lookup right after reuses that walk, and an unknown run is still not found', async () => {
  assert.ok(await locateRun(RUN));
  assert.equal(await locateRun('wf_missing'), null);
  assert.equal(await locateRun('../..'), null);
  assert.equal(walks, 1);
});

const PROBE_DIR = join(TMP, 'probe', RUN);
mkdirSync(PROBE_DIR, { recursive: true });
const JOURNAL = join(PROBE_DIR, 'journal.jsonl');
const journalLines = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
writeFileSync(JOURNAL, journalLines([
  { type: 'started', key: 'k1' },
  { type: 'started', key: 'k two' },
  { type: 'result', key: 'k1', agentId: 'aaa1' },
]));
writeFileSync(join(PROBE_DIR, 'agent-aaa1.jsonl'), '{}\n');
writeFileSync(join(PROBE_DIR, 'agent-bbb2.jsonl'), '{}\n');
writeFileSync(join(PROBE_DIR, 'agent-bbb2.meta.json'), '{}');

async function runDirFor(dir: string) {
  const files: { journal?: { mtime: number; size: number }; agents: { agentId: string; path: string; mtime: number; size: number }[] } = { agents: [] };
  for (const e of await fsp.readdir(dir)) {
    const s = await fsp.stat(join(dir, e));
    if (e === 'journal.jsonl') files.journal = { mtime: s.mtimeMs, size: s.size };
    const m = e.match(/^agent-([a-z0-9]+)\.jsonl$/);
    if (m) files.agents.push({ agentId: m[1], path: join(dir, e), mtime: s.mtimeMs, size: s.size });
  }
  return { runId: RUN, dir, sessionDir: dir, files };
}

test('a run dir probe reads agents and journal keys from the listing', async () => {
  const d = await runDirFor(PROBE_DIR);
  const probe = await probeRunDir(d);
  assert.deepEqual(probe.agentFiles.map((a) => a.agentId).sort(), ['aaa1', 'bbb2']);
  assert.equal(probe.newestAgentMtime, Math.max(...d.files.agents.map((a) => a.mtime)));
  assert.equal(probe.journalMtime, d.files.journal!.mtime);
  assert.equal(probe.newestMtime, Math.max(probe.journalMtime, probe.newestAgentMtime));
  assert.equal(probe.startedKeys.size, 2);
  assert.deepEqual([...probe.resultKeys], ['k1']);
  assert.deepEqual([...probe.doneAgentIds], ['aaa1']);
  assert.ok(probe.startedKeys.has('k two'), 'U+2028 inside a JSON string does not split the line');
});

test('journal keys: an unchanged (mtime, size) is not re-read, a changed one is', async () => {
  let reads = 0;
  const realReadFile = fsp.readFile;
  (fsp as { readFile: unknown }).readFile = (path: unknown, ...rest: unknown[]) => {
    if (path === JOURNAL) reads++;
    return (realReadFile as (...a: unknown[]) => unknown)(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    const d = await runDirFor(PROBE_DIR);
    await probeRunDir(d);
    await probeRunDir(d);
    assert.equal(reads, 0, 'served from the memo the previous test filled');

    writeFileSync(JOURNAL, journalLines([1, 2, 3, 4].map((i) => ({ type: 'started', key: `key-${i}` }))));
    const d2 = await runDirFor(PROBE_DIR);
    const probe = await probeRunDir(d2);
    await probeRunDir(d2);
    assert.equal(reads, 1, 'one read after the journal changed');
    assert.equal(probe.startedKeys.size, 4);
    assert.equal(probe.resultKeys.size, 0);
  } finally {
    (fsp as { readFile: unknown }).readFile = realReadFile;
    syncBuiltinESMExports();
  }
});

test('parseJournalKeys skips malformed lines and ignores other record types', () => {
  const k = parseJournalKeys('not json\n{"type":"started","key":"a"}\n{"type":"note","key":"b"}\n\n{"type":"result","key":"a"}');
  assert.deepEqual([...k.startedKeys], ['a']);
  assert.deepEqual([...k.resultKeys], ['a']);
  assert.equal(k.doneAgentIds.size, 0);
});
