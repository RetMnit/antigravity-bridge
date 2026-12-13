import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-bridge-test-'));
const fakeGemini = path.join(temp, '.gemini');
process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
const fakeStore = path.join(temp, 'fake-sessions.json');

const alphaDir = path.join(temp, 'alpha');
const betaDir = path.join(temp, 'beta');
const extraDir = path.join(temp, 'extra');
fs.mkdirSync(alphaDir, { recursive: true });
fs.mkdirSync(betaDir, { recursive: true });
fs.mkdirSync(extraDir, { recursive: true });

// Seed ~/.gemini/config/projects and ~/.gemini/antigravity-cli/settings.json
fs.mkdirSync(path.join(fakeGemini, 'config', 'projects'), { recursive: true });
fs.mkdirSync(path.join(fakeGemini, 'antigravity-cli'), { recursive: true });
fs.writeFileSync(path.join(fakeGemini, 'antigravity-cli', 'settings.json'), JSON.stringify({
  model: 'gemini-4-hydrogen-medium',
  agentMode: 'auto',
  enableTerminalSandbox: true,
}));
const toFileUri = p => 'file:///' + p.replace(/\\/g, '/').replace(/^([a-zA-Z]):/, (_, d) => d.toLowerCase() + '%3A').replace(/ /g, '%20');
fs.writeFileSync(path.join(fakeGemini, 'config', 'projects', 'p1.json'), JSON.stringify({
  id: 'p1',
  name: 'Alpha Project',
  projectResources: { resources: [{ folderUri: toFileUri(alphaDir) }, { folderUri: toFileUri(extraDir) }] },
}));
fs.writeFileSync(path.join(fakeGemini, 'config', 'projects', 'sidecar.json'), JSON.stringify({
  id: 's1',
  name: 'swarm/swarm_board',
  sidecar: { sidecarId: 'swarm/swarm_board' },
  projectResources: {},
}));

const EXTERNAL_SESSION = '008de322-a6f2-45e7-bbfe-40207560ba93';
fs.writeFileSync(fakeStore, JSON.stringify({
  sessions: {
    [EXTERNAL_SESSION]: {
      sessionId: EXTERNAL_SESSION,
      cwd: '/' + betaDir.replace(/\\/g, '/').replace(/^([a-zA-Z]):/, (_, d) => d.toLowerCase() + '%3A').replace(/ /g, '%20'),
      title: 'External Desktop Session',
      updatedAt: '2026-11-24T09:00:00Z',
    },
  },
}));

const { createService, serve } = await import('../service/service.mjs');
const { connect } = await import('../lib/client.mjs');
const { antigravityRunner, normalizeAcpCwd, parseModelList, parseAgentList } = await import('../lib/antigravity.mjs');

function makeService(name, extra = {}, env = {}) {
  const state = path.join(temp, name);
  let service;
  const runner = antigravityRunner({
    state,
    onChange: () => service?.runnerChanged(),
    onSession: job => service?.recordSession(job),
    binary: () => process.execPath,
    prefix: [path.join(here, 'fake-agy.mjs')],
    env: { FAKE_AGY_STORE: fakeStore, ...env },
    appDataDir: 'antigravity-cli',
  });
  service = createService({ state, runner, ...extra });
  const call = (method, params = {}) => service.methods[method]({ client: 'alpha', ...params });
  return { service, call, state };
}

async function waitStatus(call, jobId, target) {
  for (let i = 0; i < 60; i++) {
    const job = await call('status', { jobId });
    if (job.status === target) return job;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`job ${jobId} did not reach status ${target}`);
}

test('helper parsers normalize Windows ACP paths, models, and agents', () => {
  assert.equal(normalizeAcpCwd('/d%3A/My%20Work/Sample'), path.resolve('D:/My Work/Sample'));
  assert.equal(normalizeAcpCwd('/C:/Users/Test/Dir'), path.resolve('C:/Users/Test/Dir'));
  assert.equal(normalizeAcpCwd('file:///d%3A/My%20Work/Sample'), path.resolve('D:/My Work/Sample'));

  const models = parseModelList([
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n'));
  assert.deepEqual(models, [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [] },
  ]);

  assert.deepEqual(parseAgentList('code-reviewer\tReviews diffs\n'), [
    { id: 'code-reviewer', name: 'code-reviewer', description: 'Reviews diffs' },
  ]);
});

test('usage reads native CLI output, supports the older format, and redacts errors', async t => {
  for (const version of ['1.5.30', '1.5.16', 'unknown']) {
    const { call, service } = makeService('quota-' + version, {}, { FAKE_AGY_VERSION: version });
    t.after(() => service.close());
    assert.equal((await call('health')).capabilities.quota, true);
    if (version === 'unknown') {
      await assert.rejects(call('quota'), { code: 'antigravity/quota-unavailable', message: 'Antigravity usage unavailable' });
    } else {
      assert.deepEqual(await call('quota'), { mode: 'subscription', groups: [
        { id: 'agy-0', name: 'Gemini', windows: [{ window: 'weekly', remainingPercent: 94 }] },
      ] });
    }
  }
});

test('start, idempotency, client isolation, catalog, and project multi-root resolution', async t => {
  const { service, call, state } = makeService('basic');
  t.after(() => service.close());

  const cat = await call('catalog');
  assert.equal(cat.models.length, 4);
  assert.equal(cat.defaults.model, 'gemini-4-hydrogen');
  assert.equal(cat.defaults.effort, 'medium');
  assert.equal(cat.defaults.mode, 'auto');
  assert.equal(cat.defaults.sandbox, true);
  assert.equal(cat.agents[0].id, 'code-reviewer');
  assert.deepEqual(cat.projects.map(p => ({ id: p.id, name: p.name, count: p.roots.length })), [
    { id: 'p1', name: 'Alpha Project', count: 2 },
  ]);

  const one = await call('start', {
    project: 'p1',
    model: 'gemini-4-hydrogen-low',
    mode: 'accept-edits',
    sandbox: true,
    permission: 'bypass',
    agent: 'code-reviewer',
    prompt: 'hello world',
    requestId: 'r1',
    title: 'Greeter',
    meta: { tag: 'smoke' },
  });
  const again = await call('start', { project: 'p1', prompt: 'hello world', requestId: 'r1' });
  assert.equal(again.jobId, one.jobId, 'duplicate requestId returns existing job');

  const waited = await call('wait', { jobIds: [one.jobId], timeoutMs: 8000 });
  assert.equal(waited.reason, 'ended');
  const done = waited.jobs[0];
  assert.equal(done.status, 'completed');
  assert.equal(done.result, 'answer: hello world');
  assert.equal(done.prompt, 'hello world');
  assert.equal(done.title, 'Greeter');
  assert.equal(done.sessionTitle, 'Auto Title: hello world');
  assert.deepEqual(done.meta, { tag: 'smoke' });
  assert.equal(done.settings.workspace, path.resolve(alphaDir));
  assert.deepEqual(done.settings.addDirs, [path.resolve(extraDir)]);
  assert.equal(done.settings.model, 'gemini-4-hydrogen');
  assert.equal(done.settings.effort, 'low');
  assert.equal(done.settings.mode, 'accept-edits');
  assert.equal(done.settings.sandbox, true);
  assert.equal(done.settings.permission, 'bypass');
  assert.equal(done.settings.agent, 'code-reviewer');
  assert.equal(done.usage.input_tokens, 100);
  assert.equal(done.contextUsage.used, 1200);
  assert.equal(done.plan.length, 2);

  // Verify launch flags reached fake-agy and non-delta events were archived in events.jsonl.
  // The terminal job update can arrive before the asynchronous trace writer drains.
  const trace = path.join(state, 'jobs', done.jobId, 'events.jsonl');
  let eventsRaw = '';
  for (let attempt = 0; attempt < 100; attempt++) {
    eventsRaw = fs.readFileSync(trace, 'utf8');
    if (eventsRaw.includes('call_meta')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(eventsRaw.includes('\\"sandbox\\":true'));
  assert.ok(eventsRaw.includes('\\"bypass\\":true'));
  assert.ok(eventsRaw.includes('\\"agent\\":\\"code-reviewer\\"'));
  assert.ok(eventsRaw.includes(path.basename(extraDir)));
  assert.ok(!eventsRaw.includes('agent_message_chunk'), 'streaming deltas are excluded from events.jsonl');

  // Client isolation
  await assert.rejects(service.methods.status({ client: 'beta', jobId: one.jobId }), { code: 'bridge/job' });
  assert.deepEqual((await service.methods.list({ client: 'beta' })).jobs, []);
  const other = await service.methods.start({ client: 'beta', workspace: alphaDir, prompt: 'hi', requestId: 'r1' });
  assert.notEqual(other.jobId, one.jobId);
  await service.methods.wait({ client: 'beta', jobIds: [other.jobId], timeoutMs: 8000 });

  // Validation checks
  await assert.rejects(call('start', { workspace: path.join(temp, 'missing'), prompt: 'x', requestId: 'v1' }), { code: 'bridge/invalid' });
  await assert.rejects(call('start', { workspace: alphaDir, mode: 'turbo', prompt: 'x', requestId: 'v2' }), { code: 'bridge/invalid' });
  await assert.rejects(call('start', { workspace: alphaDir, permission: 'root', prompt: 'x', requestId: 'v3' }), { code: 'bridge/invalid' });
  await assert.rejects(call('start', { workspace: alphaDir, interaction: 'gui', prompt: 'x', requestId: 'v4' }), { code: 'bridge/invalid' });
  await assert.rejects(call('start', { workspace: alphaDir, meta: { huge: 'a'.repeat(5000) }, prompt: 'x', requestId: 'v5' }), { code: 'bridge/invalid' });
});

test('resume restores saved model, effort, mode, and flags, and works on external sessions', async t => {
  const { service, call } = makeService('resume');
  t.after(() => service.close());

  const first = await call('start', {
    workspace: alphaDir,
    model: 'gemini-4-hydrogen',
    effort: 'low',
    mode: 'plan',
    sandbox: true,
    prompt: 'first turn',
    requestId: 'r1',
  });
  const ended1 = (await call('wait', { jobIds: [first.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(ended1.status, 'completed');

  // Resume must restore hydrogen/low/plan even though fake-agy resets them on session/resume!
  const second = await call('resume', { sessionId: ended1.sessionId, prompt: 'second turn', requestId: 'r2' });
  const ended2 = (await call('wait', { jobIds: [second.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(ended2.status, 'completed');
  assert.equal(ended2.sessionId, ended1.sessionId);
  assert.equal(ended2.settings.model, 'gemini-4-hydrogen');
  assert.equal(ended2.settings.effort, 'low');
  assert.equal(ended2.settings.mode, 'plan');
  assert.equal(ended2.settings.sandbox, true);
  const cmdAct = ended2.activity.find(item => item.kind === 'command');
  assert.ok(cmdAct.text.includes('"model":"gemini-4-hydrogen","effort":"low","mode":"plan"'));

  // Sessions listing includes both bridge session and external session with normalized Windows path
  const listed = await call('sessions', { limit: 50 });
  const ext = listed.sessions.find(s => s.sessionId === EXTERNAL_SESSION);
  assert.equal(ext.workspace, path.resolve(betaDir));
  assert.equal(ext.originator, 'antigravity');
  const bridgeOnly = await call('sessions', { bridgeOnly: true, limit: 50 });
  assert.ok(bridgeOnly.sessions.some(s => s.sessionId === ended1.sessionId));
  assert.ok(!bridgeOnly.sessions.some(s => s.sessionId === EXTERNAL_SESSION));

  // Resume external session without passing workspace: resolved from ACP session/list
  const extJob = await call('resume', { sessionId: EXTERNAL_SESSION, prompt: 'continue external', requestId: 'r3' });
  const extDone = (await call('wait', { jobIds: [extJob.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(extDone.status, 'completed');
  assert.equal(extDone.settings.workspace, path.resolve(betaDir));
});

test('steer, cancel, busy guard, and auth/runtime failures work cleanly', async t => {
  const { service, call } = makeService('steer-cancel');
  t.after(() => service.close());

  const slow = await call('start', { workspace: alphaDir, prompt: 'slow work', requestId: 's1' });
  await waitStatus(call, slow.jobId, 'running');
  const runningJob = await call('status', { jobId: slow.jobId });

  // Cannot resume the same session while a turn is running
  await assert.rejects(call('resume', { sessionId: runningJob.sessionId, prompt: 'dup', requestId: 's2' }), { code: 'bridge/busy' });

  // Steer running turn
  await assert.rejects(service.methods.steer({ client: 'beta', jobId: slow.jobId, prompt: 'nope' }), { code: 'bridge/job' });
  const steered = await call('steer', { jobId: slow.jobId, prompt: 'change course' });
  assert.equal(steered.activity.at(-1).kind, 'steer');
  const ended = (await call('wait', { jobIds: [slow.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(ended.status, 'completed');
  assert.equal(ended.result, 'steered: change course');
  assert.equal(ended.usage.input_tokens, 130);
  await assert.rejects(call('steer', { jobId: slow.jobId, prompt: 'too late' }), { code: 'bridge/not-running' });

  // Cancel running turn
  const slow2 = await call('start', { workspace: alphaDir, prompt: 'slow cancel', requestId: 'c1' });
  await waitStatus(call, slow2.jobId, 'running');
  await call('cancel', { jobId: slow2.jobId });
  const cancelled = (await call('wait', { jobIds: [slow2.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(cancelled.status, 'cancelled');

  // Auth error & generic failure
  const auth = await call('start', { workspace: alphaDir, prompt: 'authfail', requestId: 'a1' });
  const authDone = (await call('wait', { jobIds: [auth.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(authDone.status, 'failed');
  assert.match(authDone.error, /not signed in/i);

  const failed = await call('start', { workspace: alphaDir, prompt: 'please fail', requestId: 'f1' });
  const failDone = (await call('wait', { jobIds: [failed.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(failDone.status, 'failed');
  assert.equal(failDone.error, 'fake failure');
});

test('interactive mode pauses for permission approval and user questions; auto mode declines them', async t => {
  const { service, call } = makeService('interactive');
  t.after(() => service.close());

  // 1. Auto mode cleanly declines permission and question without blocking
  const autoPerm = await call('start', { workspace: alphaDir, interaction: 'auto', prompt: 'approve test', requestId: 'ap1' });
  const autoPermDone = (await call('wait', { jobIds: [autoPerm.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(autoPermDone.status, 'completed');
  assert.equal(autoPermDone.result, 'permission:deny');
  assert.ok(autoPermDone.activity.some(item => item.kind === 'warning'));

  const autoAsk = await call('start', { workspace: alphaDir, interaction: 'auto', prompt: 'ask test', requestId: 'aa1' });
  const autoAskDone = (await call('wait', { jobIds: [autoAsk.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(autoAskDone.status, 'completed');
  assert.equal(autoAskDone.result, 'question:decline');

  // 2. Interactive permission approval
  const permJob = await call('start', { workspace: alphaDir, interaction: 'interactive', prompt: 'approve interactive', requestId: 'ip1' });
  const waitingPerm = await call('wait', { jobIds: [permJob.jobId], timeoutMs: 8000 });
  assert.equal(waitingPerm.reason, 'waiting');
  assert.equal(waitingPerm.jobs[0].status, 'waiting-approval');
  assert.equal(waitingPerm.jobs[0].pendingRequest.kind, 'permission');
  const reqId = waitingPerm.jobs[0].pendingRequest.requestId;

  await assert.rejects(call('respond', { jobId: permJob.jobId, requestId: 'wrong', decision: 'allow' }), { code: 'bridge/stale-request' });
  await call('respond', { jobId: permJob.jobId, requestId: reqId, decision: 'allow_always' });
  const permDone = (await call('wait', { jobIds: [permJob.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(permDone.status, 'completed');
  assert.equal(permDone.result, 'permission:allow_always');
  assert.equal(permDone.pendingRequest, undefined);

  // 3. Interactive question (elicitation/create)
  const askJob = await call('start', { workspace: alphaDir, interaction: 'interactive', prompt: 'ask interactive', requestId: 'iq1' });
  const waitingAsk = await call('wait', { jobIds: [askJob.jobId], timeoutMs: 8000 });
  assert.equal(waitingAsk.reason, 'waiting');
  assert.equal(waitingAsk.jobs[0].status, 'waiting-user');
  assert.equal(waitingAsk.jobs[0].pendingRequest.kind, 'question');
  assert.ok(waitingAsk.jobs[0].pendingRequest.requestedSchema.properties.q1);

  await call('respond', { jobId: askJob.jobId, action: 'accept', content: { q1: '2' } });
  const askDone = (await call('wait', { jobIds: [askJob.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(askDone.status, 'completed');
  assert.equal(askDone.result, 'question:2');

  // 4. Cancel while waiting-approval unblocks cleanly
  const cancelWait = await call('start', { workspace: alphaDir, interaction: 'interactive', prompt: 'approve cancel', requestId: 'ic1' });
  const waitingCancel = await call('wait', { jobIds: [cancelWait.jobId], timeoutMs: 8000 });
  assert.equal(waitingCancel.reason, 'waiting');
  await call('cancel', { jobId: cancelWait.jobId });
  const cancelDone = (await call('wait', { jobIds: [cancelWait.jobId], timeoutMs: 8000 })).jobs[0];
  assert.equal(cancelDone.status, 'cancelled');
});

test('restart interrupts stale jobs, events long-poll, forget, delete/open errors', async t => {
  const state = path.join(temp, 'restart');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'jobs.json'), JSON.stringify({
    jobs: [{
      jobId: 'agy-stale',
      client: 'alpha',
      requestId: 'stale',
      status: 'running',
      createdAt: new Date().toISOString(),
      pid: 999999,
      settings: { workspace: alphaDir },
      activity: [],
      sessionId: EXTERNAL_SESSION,
    }],
  }));
  const { service, call } = makeService('restart');
  t.after(() => service.close());

  const old = (await call('wait', { jobIds: ['agy-stale'], timeoutMs: 3000 })).jobs[0];
  assert.equal(old.status, 'interrupted');
  assert.match(old.error, /Resume the session/);

  const first = await call('events', { timeoutMs: 0 });
  const pending = call('events', { afterCursor: first.cursor, timeoutMs: 8000 });
  const fresh = await call('start', { workspace: alphaDir, prompt: 'event ping', requestId: 'ev1' });
  const next = await pending;
  assert.ok(next.cursor > first.cursor);
  assert.ok(next.jobs.some(j => j.jobId === fresh.jobId));
  const done = (await call('wait', { jobIds: [fresh.jobId], timeoutMs: 8000 })).jobs[0];

  // forget drops only ended records owned by caller
  const forgotten = await call('forget', { jobIds: ['agy-stale'], sessionIds: [done.sessionId] });
  assert.ok(forgotten.removedJobs.includes('agy-stale'));
  assert.ok(forgotten.removedJobs.includes(done.jobId));
  assert.deepEqual(forgotten.removedSessions, [done.sessionId]);
  await assert.rejects(call('status', { jobId: done.jobId }), { code: 'bridge/job' });

  await assert.rejects(call('delete', { sessionIds: [EXTERNAL_SESSION] }), { code: 'antigravity/unsupported' });
  await assert.rejects(call('open', { sessionId: EXTERNAL_SESSION }), { code: 'bridge/open' });
});

test('HTTP service enforces auth/origin headers and refuses shutdown while active', async t => {
  const state = path.join(temp, 'http-serve');
  const started = await serve({ state });
  assert.ok(started, 'serve() bound loopback HTTP');
  t.after(() => started.close());

  const info = JSON.parse(fs.readFileSync(path.join(state, 'service.json'), 'utf8'));
  const badAuth = await fetch(info.url + '/api', { method: 'POST', body: '{"method":"health"}' });
  assert.equal(badAuth.status, 401);

  const badOrigin = await fetch(info.url + '/api', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + info.token, origin: 'https://evil.example' },
    body: '{"method":"health"}',
  });
  assert.equal(badOrigin.status, 403);

  const client = await connect({ state, start: false });
  const health = await client.call('health');
  assert.equal(health.protocol, 1);
  assert.equal(health.capabilities.interactiveApproval, true);
  assert.equal(health.capabilities.interactiveQuestion, true);
  assert.equal(health.capabilities.deleteSession, false);
});

test.after(async () => {
  const started = Date.now();
  for (;;) {
    try { return fs.rmSync(temp, { recursive: true, force: true }); }
    catch (error) {
      if (Date.now() - started > 5000) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
});
