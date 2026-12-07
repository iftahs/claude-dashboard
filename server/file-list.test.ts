import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FULL_STAT_MS, HOT_MS, hotDirsOf, needsReaddir, needsStat, sharedFileList, sharedWorkflowListing, shouldDescend, workflowKind,
} from './file-list.ts';

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

test('a path is stat-ed when unseen, hot, or the full sweep is due', () => {
  const cold = { mtimeMs: NOW - HOT_MS - 1, size: 10 };
  const hot = { mtimeMs: NOW - HOT_MS + 1, size: 10 };
  assert.equal(needsStat(undefined, NOW, false), true, 'new path');
  assert.equal(needsStat(hot, NOW, false), true, 'modified within the hot window');
  assert.equal(needsStat(cold, NOW, false), false, 'cold file reuses its stat');
  assert.equal(needsStat(cold, NOW, true), true, 'full sweep stats everything');
  assert.ok(FULL_STAT_MS >= 1_000);
});

test('cowork: below a .claude dir only projects is entered, except under .claude/projects', () => {
  const s = (dir: string, child: string) => shouldDescend(dir, child, 'cowork');
  const session = '/c/acct/prof/local_1';
  assert.equal(s(`${session}/.claude`, 'projects'), true);
  for (const n of ['backups', 'sessions', 'tasks', 'skills', 'session-env', 'shell-snapshots', 'plans']) {
    assert.equal(s(`${session}/.claude`, n), false, n);
  }
  assert.equal(s(session, '.claude'), true, 'the .claude dir itself is entered');
  assert.equal(s(session, 'outputs'), true, 'siblings of .claude are not skipped');
  assert.equal(s(`${session}/outputs`, '.claude'), true);
  assert.equal(s(`${session}/outputs/.claude`, 'projects'), true, 'a nested .claude/projects holds real files');
  assert.equal(s(`${session}/outputs/.claude`, 'backups'), false);
  assert.equal(s(`${session}/.claude/projects`, 'C--demo'), true);
  assert.equal(s(`${session}/.claude/projects/C--demo`, 'subagents'), true);
  assert.equal(s(`${session}/.claude/projects/C--demo/.claude`, 'backups'), true, 'already under .claude/projects');
  const win = ['C:', 'acct', 'prof', 'local_1', '.claude'].join('\\');
  assert.equal(s(win, 'backups'), false, 'windows separators');
  assert.equal(s(win, 'projects'), true);
});

test('code and codex walks are never pruned', () => {
  assert.equal(shouldDescend('/h/.claude', 'backups', 'code'), true);
  assert.equal(shouldDescend('/h/.codex/sessions/.claude', 'backups', 'codex'), true);
});

test('workflowKind matches only journals and run dirs at their exact depth', () => {
  assert.equal(workflowKind(['p', 's', 'workflows'], 'wf_1.json', false), 'journal');
  assert.equal(workflowKind(['p', 's', 'workflows'], 'notes.json', false), null);
  assert.equal(workflowKind(['p', 's', 'workflows'], 'wf_1.js', false), null);
  assert.equal(workflowKind(['p', 's', 'x', 'workflows'], 'wf_1.json', false), null);
  assert.equal(workflowKind(['p', 's', 'subagents', 'workflows'], 'wf_1.json', false), null, 'not a final journal');
  assert.equal(workflowKind(['p', 's', 'subagents', 'workflows'], 'wf_1', true), 'runDir');
  assert.equal(workflowKind(['p', 's', 'subagents', 'workflows'], 'other', true), null);
  assert.equal(workflowKind(['p', 's', 'workflows'], 'wf_1', true), null);
});

test('the listing collects workflow journals and run dirs for the code root only, and keeps them out of the transcript list', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dash-file-list-'));
  const saved = { c: process.env.CLAUDE_DIR, w: process.env.COWORK_DIR, x: process.env.CODEX_DIR };
  try {
    process.env.CLAUDE_DIR = join(tmp, 'claude');
    process.env.COWORK_DIR = join(tmp, 'cowork');
    process.env.CODEX_DIR = join(tmp, 'codex');
    const put = (p: string, body = '{}') => {
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, body);
    };
    const sess = join(tmp, 'claude', 'projects', 'C--demo', 'sess1');
    put(join(sess, 'workflows', 'wf_1.json'));
    put(join(sess, 'workflows', 'notes.json'));
    put(join(sess, 'workflows', 'scripts', 'a-wf_1.js'));
    put(join(sess, 'x', 'workflows', 'wf_9.json'));
    put(join(sess, 'subagents', 'workflows', 'wf_1', 'journal.jsonl'));
    put(join(sess, 'subagents', 'workflows', 'wf_1', 'agent-a1.jsonl'));
    put(join(sess, 'subagents', 'workflows', 'other', 'agent-a2.jsonl'));
    put(join(sess, '..', 'sess1.jsonl'));
    const cw = join(tmp, 'cowork', 'acct', 'prof', 'local_1', '.claude', 'projects', 'C--demo', 'sess2');
    put(join(cw, 'workflows', 'wf_c.json'));
    put(join(cw, 'subagents', 'workflows', 'wf_c', 'agent-c1.jsonl'));

    const listing = await sharedWorkflowListing(0);
    assert.deepEqual(listing.journals.map((j) => j.path), [join(sess, 'workflows', 'wf_1.json')]);
    assert.ok(listing.journals[0].size > 0 && listing.journals[0].mtimeMs > 0);
    assert.deepEqual(listing.runDirs, [join(sess, 'subagents', 'workflows', 'wf_1')]);
    const names = listing.files.map((f) => f.path.slice(tmp.length + 1).replace(/\\/g, '/'));
    assert.deepEqual(names, [
      'claude/projects/C--demo/sess1.jsonl',
      'claude/projects/C--demo/sess1/subagents/workflows/other/agent-a2.jsonl',
      'claude/projects/C--demo/sess1/subagents/workflows/wf_1/agent-a1.jsonl',
      'claude/projects/C--demo/sess1/subagents/workflows/wf_1/journal.jsonl',
      'cowork/acct/prof/local_1/.claude/projects/C--demo/sess2/subagents/workflows/wf_c/agent-c1.jsonl',
    ]);
    assert.deepEqual((await sharedFileList(60_000)).map((f) => f.path), listing.files.map((f) => f.path));
  } finally {
    for (const [k, v] of [['CLAUDE_DIR', saved.c], ['COWORK_DIR', saved.w], ['CODEX_DIR', saved.x]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('needsReaddir: roots, unseen and hot directories are read; cold cached ones wait for the full pass', () => {
  const hot = new Set(['/p/a']);
  assert.equal(needsReaddir('/p', true, true, hot, false), true, 'scan root');
  assert.equal(needsReaddir('/p/new', false, false, hot, false), true, 'never listed');
  assert.equal(needsReaddir('/p/a', false, true, hot, false), true, 'holds a hot file');
  assert.equal(needsReaddir('/p/cold', false, true, hot, false), false, 'cold and cached');
  assert.equal(needsReaddir('/p/cold', false, true, hot, true), true, 'full pass');
});

test('hotDirsOf: every ancestor of a hot file below its root, nothing for cold files', () => {
  const now = 10 * HOT_MS;
  const sep = join('a', 'b').slice(1, -1);
  const root = ['', 'data', 'projects'].join(sep);
  const hotFile = [root, 'proj', 'sess', 'subagents', 'agent-1.jsonl'].join(sep);
  const coldFile = [root, 'old', 'x.jsonl'].join(sep);
  const dirs = hotDirsOf(
    [{ path: hotFile, mtimeMs: now - 1000 }, { path: coldFile, mtimeMs: now - HOT_MS - 1 }],
    new Set([root]),
    now,
  );
  assert.deepEqual([...dirs].sort(), [
    [root, 'proj'].join(sep),
    [root, 'proj', 'sess'].join(sep),
    [root, 'proj', 'sess', 'subagents'].join(sep),
  ].sort());
});
