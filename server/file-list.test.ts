import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FULL_STAT_MS, HOT_MS, needsStat, shouldDescend } from './file-list.ts';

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
