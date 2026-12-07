import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INSIGHTS_MAX_FILE_BYTES, parseFileRows, type FileRows } from './scan-pass.ts';
import { mergeRows } from './merge.ts';
import { slimRows } from './event-store.ts';
import { buildEffort, buildWeekly } from './aggregate.ts';
import { buildContributors } from './contributors.ts';
import { buildPermissions, buildTurnLatency, scopeInsights } from './insights.ts';
import { buildSessionRows } from './sessions.ts';
import { buildSessionUsage } from './session-usage.ts';
import { summarizeSources } from './sources.ts';

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const iso = (ms: number) => new Date(T0 + ms).toISOString();

const iter = (type: string, model: string | undefined, input: number, output: number) => ({
  type, ...(model ? { model } : {}),
  input_tokens: input, output_tokens: output, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50,
  cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 20 },
});

function assistant(over: Record<string, unknown> = {}, usage?: Record<string, unknown>, at = 0) {
  return {
    type: 'assistant', sessionId: 's1', timestamp: iso(at), requestId: 'req1',
    message: {
      id: 'msg1', role: 'assistant', model: 'claude-opus-4-8', content: [],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, ...usage },
    },
    ...over,
  };
}

async function parse(lines: object[], opts: { name?: string; size?: number; dir?: string } = {}): Promise<FileRows> {
  const dir = await mkdtemp(join(tmpdir(), 'advisor-test-'));
  try {
    const sub = opts.dir ? join(dir, opts.dir) : dir;
    await mkdir(sub, { recursive: true });
    const path = join(sub, opts.name ?? 's1.jsonl');
    await writeFile(path, lines.map((l) => JSON.stringify(l)).join('\n'));
    return await parseFileRows({ path, source: 'code', mtimeMs: 0, size: opts.size ?? 100 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const advisorLine = (at: number, scale: number) => assistant({}, {
  iterations: [
    iter('message', 'claude-opus-4-8', 10, 5),
    iter('advisor_message', 'claude-fable-5-1', 1000 * scale, 200 * scale),
    iter('advisor_message', 'claude-fable-5-2', 500 * scale, 100 * scale),
    iter('advisor_message', 'claude-fable-5-1', 1000 * scale, 200 * scale),
  ],
}, at);

test('repeat lines of one message give one advisor row per model, keep-max; a keyless parent gives none', async () => {
  const rows = await parse([advisorLine(0, 1), advisorLine(1, 3), advisorLine(2, 2)]);
  const adv = rows.usage.filter((u) => u.advisor);
  assert.equal(rows.usage.length, 3);
  assert.deepEqual(adv.map((u) => u.dedupKey).sort(), ['req1:msg1#advisor:claude-fable-5-1', 'req1:msg1#advisor:claude-fable-5-2']);
  const f1 = adv.find((u) => u.model === 'claude-fable-5-1')!;
  assert.equal(f1.inputTokens, 6000); // two iterations of the winning (scale 3) line
  assert.equal(f1.outputTokens, 1200);
  assert.equal(f1.cacheReadTokens, 2000);
  assert.equal(f1.cacheCreateTokens, 100);
  assert.equal(f1.cacheWrite1hTokens, 40);
  assert.deepEqual(f1.tools, []);
  assert.equal(f1.effort, '');

  const keyless = await parse([{ ...advisorLine(0, 1), requestId: undefined, message: { ...advisorLine(0, 1).message, id: undefined } }]);
  assert.equal(keyless.usage.filter((u) => u.advisor).length, 0);
  assert.equal(keyless.usage.length, 1);
});

test('the same advisor row in two files merges to one event and leaves the parent alone', async () => {
  const a = await parse([advisorLine(0, 1)], { name: 'a.jsonl' });
  const b = await parse([advisorLine(0, 1)], { name: 'b.jsonl' });
  const { events } = mergeRows([a, b], []);
  assert.equal(events.length, 3);
  assert.equal(events.filter((e) => e.advisor).length, 2);
  const parent = events.find((e) => !e.advisor)!;
  assert.equal(parent.inputTokens, 10);
  assert.equal(parent.model, 'claude-opus-4-8');
});

test('effort, cache efficiency and contributor request counts ignore advisor rows; claudeSplit partitions', async () => {
  const rows = await parse([advisorLine(0, 1)]);
  const { events } = mergeRows([rows], []);
  const now = T0 + 60_000;

  const effort = buildEffort(events, now, 1);
  assert.equal(effort.efforts.reduce((n, e) => n + e.messages, 0), 1);

  const weekly = buildWeekly(events, now, 7);
  const parentOnly = events.filter((e) => !e.advisor);
  const day = weekly.cacheEfficiency[0];
  assert.equal(day.cacheReadTokens, parentOnly.reduce((n, e) => n + e.cacheReadTokens, 0));

  const split = weekly.claudeSplit;
  const sum = split.code.effectiveTokens + split.cowork.effectiveTokens + split.advisor.effectiveTokens;
  assert.equal(sum, weekly.totals.effectiveTokens);
  assert.ok(split.advisor.effectiveTokens > 0);
  assert.equal(split.code.effectiveTokens, 15);

  const contrib = buildContributors(events, now);
  assert.equal(contrib.day.requestCount, 1);
  assert.ok(contrib.day.behaviors.some((b) => b.key === 'advisor'));

  const sources = summarizeSources(events, { claudeDir: '', codexDir: '', coworkDir: null });
  assert.equal(sources.code.events, 1);
});

const costState = (sessionId: string, cost: number, startTime: number) => ({
  type: 'cost-state', sessionId, totalCostUSD: cost, totalAPIDuration: cost * 1000, totalAPIDurationWithoutRetries: cost * 900,
  totalToolDuration: 50, totalDuration: 9000, startTime, hasUnknownModelCost: false,
  modelUsage: { 'claude-opus-4-8': { costUSD: cost, thinkingTokens: 7 } },
});

test('cost-state keeps the largest per (session, start), sums across starts, survives oversized files, skips sidechains', async () => {
  const lines = [assistant(), costState('s1', 1, T0), costState('s1', 3, T0), costState('s1', 2, T0 + 5000)];
  const rows = await parse(lines);
  assert.equal(rows.costStates?.length, 2);
  const { insights } = mergeRows([rows], []);
  const cli = insights.sessionsMeta.get('s1')!.cli!;
  assert.equal(cli.costUSD, 5);
  assert.equal(cli.thinkingTokens, 14);
  assert.equal(cli.byModel['claude-opus-4-8'], 5);

  const big = await parse(lines, { size: INSIGHTS_MAX_FILE_BYTES + 1 });
  assert.equal(big.costStates?.length, 2);
  assert.equal(mergeRows([big], []).insights.sessionsMeta.get('s1')!.cli!.costUSD, 5);

  const side = await parse(lines, { dir: 's1/subagents', name: 'agent-abc.jsonl' });
  assert.equal(side.costStates?.length, 0);
});

test('thinking time on a non-winning usage line survives', async () => {
  const rows = await parse([
    assistant({ thinkingDurationMs: 5000 }, { output_tokens: 1 }, 0),
    assistant({}, { output_tokens: 400 }, 10),
  ]);
  assert.equal(rows.usage.length, 1);
  assert.equal(rows.usage[0].outputTokens, 400);
  assert.equal(rows.thinking?.length, 1);
  assert.equal(rows.thinking?.[0].ms, 5000);
  const { insights } = mergeRows([rows], []);
  assert.equal(insights.thinking.length, 1);
  const stats = buildTurnLatency(insights, 7, T0 + 60_000).thinking;
  assert.equal(stats?.responses, 1);
  assert.equal(stats?.totalMs, 5000);
});

const toolUse = (id: string, name: string, at: number, key: string) => ({
  ...assistant({ requestId: `r-${key}` }, undefined, at),
  message: { ...assistant().message, id: `m-${key}`, content: [{ type: 'tool_use', id, name, input: {} }] },
});
const toolResult = (id: string, at: number, extra: Record<string, unknown> = {}, block: Record<string, unknown> = {}) => ({
  type: 'user', sessionId: 's1', timestamp: iso(at), uuid: `u-${id}`,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...block }] },
  ...extra,
});

test('permission decisions attach to the tool result, survive slimRows, leave rejected alone; buildPermissions buckets them', async () => {
  const rows = await parse([
    toolUse('t1', 'Bash', 0, '1'), toolResult('t1', 1, { permissionDecision: { decision: 'accept', source: 'user_temporary', reasonType: 'other' } }),
    toolUse('t2', 'Bash', 2, '2'), toolResult('t2', 3, { permissionDecision: { decision: 'accept', source: 'config', reasonType: 'classifier' } }),
    toolUse('t3', 'Edit', 4, '3'),
    toolResult('t3', 5, { permissionDecision: { decision: 'reject', source: 'user_permanent', reasonType: 'rule', ruleSource: 'localSettings' } }, { is_error: true, content: "The user doesn't want to proceed with this tool use." }),
    toolUse('t4', 'Read', 6, '4'), toolResult('t4', 7),
    toolUse('t5', 'Read', 8, '5'), toolResult('t5', 9, { permissionDecision: { decision: 'accept', source: 'hook', reasonType: 'hook' } }),
  ]);
  const by = new Map(rows.toolResults.map((r) => [r.toolId, r]));
  assert.equal(by.get('t1')?.perm?.source, 'user_temporary');
  assert.equal(by.get('t3')?.perm?.rule, 'localSettings');
  assert.equal(by.get('t3')?.rejected, true);
  assert.equal(by.get('t4')?.perm, undefined);

  const slim = slimRows(rows);
  assert.equal(slim.toolResults.find((r) => r.toolId === 't1')?.perm?.decision, 'accept');
  assert.equal(slim.toolResults.find((r) => r.toolId === 't4'), undefined);

  const { insights } = mergeRows([slim], []);
  const p = buildPermissions(insights, 7, T0 + 60_000);
  assert.equal(p.decided, 4);
  assert.equal(p.unrecorded, 1);
  const how = Object.fromEntries(p.byHow.map((h) => [h.key, [h.accepts, h.rejects]]));
  assert.deepEqual(how, { user: [1, 1], classifier: [1, 0], hook: [1, 0] });
  assert.deepEqual(p.askedByTool.map((t) => [t.name, t.asked]).sort(), [['Bash', 1], ['Edit', 1]]);
  assert.equal(p.byPlatform.codex, null);
  assert.equal(p.byPlatform.claude?.decided, 4);

  const copy = mergeRows([rows, await parse([toolResult('t1', 1)], { name: 'b.jsonl' })], []);
  assert.equal(copy.insights.toolResults.get('t1')?.perm?.source, 'user_temporary', 'a later copy without perm keeps it');
});

test('a meta prompt with a turnOrigin starts a turn; unknown origins become other', async () => {
  const prompt = (uuid: string, at: number, extra: Record<string, unknown>) => ({
    type: 'user', sessionId: 's1', timestamp: iso(at), uuid, message: { role: 'user', content: 'hi there' }, ...extra,
  });
  const reply = (key: string, at: number) => ({
    ...assistant({ requestId: `r${key}` }, undefined, at), message: { ...assistant().message, id: `m${key}` },
  });
  const rows = await parse([
    prompt('p1', 0, { turnOrigin: 'human' }), reply('1', 1000),
    prompt('p2', 2000, { turnOrigin: 'peer', isMeta: true }), reply('2', 3000),
    prompt('p3', 4000, { turnOrigin: 'brand_new_kind' }), reply('3', 5000),
    prompt('p4', 6000, { isMeta: true }), reply('4', 7000),
    prompt('p5', 8000, {}), reply('5', 9000),
  ]);
  const origin = new Map(rows.turns?.map((t) => [t.key, t.origin]));
  assert.equal(origin.get('p1'), 'human');
  assert.equal(origin.get('p2'), 'peer');
  assert.equal(origin.get('p3'), 'other');
  assert.equal(origin.has('p4'), false, 'a meta line without an origin still starts nothing');
  assert.equal(origin.get('p5'), undefined);
  assert.equal(rows.turns?.length, 4);

  const { insights } = mergeRows([rows], []);
  const keys = buildTurnLatency(insights, 7, T0 + 60_000).origins!.map((o) => o.key).sort();
  assert.deepEqual(keys, ['human', 'other', 'peer', 'unknown']);
});

test('rows cached before the new arrays existed still merge and slim', async () => {
  const rows = await parse([assistant()]);
  const old: FileRows = { ...rows };
  delete old.costStates;
  delete old.thinking;
  const slim = slimRows(old);
  assert.deepEqual(slim.costStates, []);
  assert.deepEqual(slim.thinking, []);
  const { events, insights } = mergeRows([old, slim], []);
  assert.equal(events.length, 1);
  assert.deepEqual(insights.thinking, []);
  assert.equal(scopeInsights(insights, 'codex').thinking.length, 0);
});

test('session rows and usage expose the CLI totals and name advisors', async () => {
  const rows = await parse([advisorLine(0, 1), costState('s1', 2, T0)]);
  const { events, insights } = mergeRows([rows], []);
  const sr = buildSessionRows(events, insights, [], 'all', new Map());
  assert.equal(sr[0].cli_cost, 2);
  assert.equal(sr[0].thinking_tokens, 7);
  const usage = buildSessionUsage('s1', events, insights, new Map())!;
  assert.equal(usage.cli?.costUSD, 2);
  assert.deepEqual(usage.contributors.filter((c) => c.kind === 'advisor').map((c) => c.name).sort(), ['claude-fable-5-1', 'claude-fable-5-2']);
  assert.equal(usage.cacheHitRate, 100 / (10 + 100 + 0));
});

test('turns another agent started stay out of the turn-time stats but count as active time and in origins', () => {
  const now = Date.UTC(2026, 11, 7);
  const turn = (i: number, durationMs: number, origin?: 'human' | 'peer') => ({
    key: `t${i}`, ts: now - 3_600_000 + i, sessionId: 's1', source: 'code' as const, durationMs, ttftMs: 1000,
    ...(origin ? { origin } : {}),
  });
  const d = {
    toolCalls: [], toolResults: new Map(), taskSpawns: [], sessionsMeta: new Map(), searchCorpus: new Map(),
    limitHits: [], rateLimitSnaps: [], lineChanges: [], prLinks: [], thinking: [],
    turns: [turn(1, 60_000, 'human'), turn(2, 80_000), turn(3, 5_000, 'peer'), turn(4, 7_000, 'peer'), turn(5, 100_000, 'human')],
  } as unknown as Parameters<typeof buildTurnLatency>[0];
  const out = buildTurnLatency(d, 7, now);
  assert.equal(out.turns, 3);
  assert.equal(out.medianMs, 80_000);
  assert.equal(out.activeMs, 252_000);
  assert.equal(out.origins.find((o) => o.key === 'peer')?.turns, 2);
  assert.equal(out.histogram.reduce((s, h) => s + h.total, 0), 3);
});
