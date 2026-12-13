import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  STATE, VERSION, PROTOCOL, BridgeError, atomic, readJson, now, summary,
  terminal, waiting, clientOf, validateMeta,
} from '../lib/common.mjs';
import {
  antigravityRunner, catalog, projectList,
  MODES, PERMISSIONS, INTERACTIONS, EFFORT_ORDER, SESSION_ID,
} from '../lib/antigravity.mjs';

const RETAIN_DAYS = 30;
const RETAIN_PER_CLIENT = 500;

const CAPABILITIES = {
  quota: true,
  steer: true,
  cancel: true,
  interactiveApproval: true,
  interactiveQuestion: true,
  deleteSession: false,
  openDesktop: false,
};

export function createService({ state = STATE, runner, appDataDir, clock = Date.now } = {}) {
  const jobsFile = path.join(state, 'jobs.json');
  const sessionsFile = path.join(state, 'sessions.json');
  const jobs = new Map((readJson(jobsFile, { jobs: [] }).jobs ?? []).map(job => [job.jobId, job]));
  const sessionStore = new Map(Object.entries(readJson(sessionsFile, { sessions: {} }).sessions ?? {}));
  const changes = new EventEmitter();
  changes.setMaxListeners(200);
  let cursor = 0, saveTimer;

  const saveNow = () => {
    atomic(jobsFile, { jobs: [...jobs.values()] });
    atomic(sessionsFile, { sessions: Object.fromEntries(sessionStore) });
  };
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 50);
  };
  const changed = () => {
    cursor++;
    save();
    changes.emit('change');
  };

  function recordSession(job) {
    if (!job.sessionId) return;
    const prev = sessionStore.get(job.sessionId);
    const { workspace, addDirs, model, effort, mode, sandbox, permission, agent } = job.settings;
    sessionStore.set(job.sessionId, {
      sessionId: job.sessionId,
      client: prev?.client ?? job.client,
      originator: prev?.originator ?? (job.resumeOf ? 'antigravity' : 'antigravity-bridge'),
      createdAt: prev?.createdAt ?? job.createdAt,
      updatedAt: job.updatedAt ?? now(),
      title: job.sessionTitle || job.title || prev?.title,
      settings: {
        workspace,
        ...(addDirs?.length ? { addDirs } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(mode ? { mode } : {}),
        sandbox: Boolean(sandbox),
        permission: permission ?? 'default',
        ...(agent ? { agent } : {}),
      },
    });
    save();
  }

  runner ??= antigravityRunner({ state, appDataDir, onChange: changed, onSession: recordSession });

  let catalogCache;
  let sessionListCache;
  let cachedVersion;

  const getVersion = () => {
    if (cachedVersion === undefined) {
      try { cachedVersion = runner.version?.() ?? 'unknown'; } catch { cachedVersion = 'unknown'; }
    }
    return cachedVersion;
  };

  async function getCatalog(refresh = false) {
    if (refresh || !catalogCache || clock() - catalogCache.at > 600000) {
      const [models, agents] = await Promise.all([
        Promise.resolve().then(() => runner.models()).catch(() => catalogCache?.models ?? []),
        Promise.resolve().then(() => runner.agents?.() ?? []).catch(() => catalogCache?.agents ?? []),
      ]);
      catalogCache = { at: clock(), models, agents };
    }
    return catalog({ models: catalogCache.models, agents: catalogCache.agents, appDataDir });
  }

  async function getAcpSessions(refresh = false) {
    if (refresh || !sessionListCache || clock() - sessionListCache.at > 10000) {
      try {
        sessionListCache = { at: clock(), list: await runner.sessions() };
      } catch {
        return sessionListCache?.list ?? [];
      }
    }
    return sessionListCache.list;
  }

  const nonEmptyString = (key, value) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim()) throw new BridgeError('bridge/invalid', 'Invalid ' + key);
    return value.trim();
  };

  function resolveStartSettings(input) {
    let workspace = nonEmptyString('workspace', input.workspace);
    let addDirs;
    if (input.project !== undefined) {
      const projectId = nonEmptyString('project', input.project);
      const project = projectList().projects.find(item => item.id === projectId);
      if (!project) throw new BridgeError('bridge/invalid', 'Unknown Antigravity project ' + projectId);
      workspace = project.root;
      if (project.roots.length > 1) addDirs = project.roots.slice(1);
    }
    if (!workspace || !fs.existsSync(workspace)) {
      throw new BridgeError('bridge/invalid', 'workspace does not exist: ' + workspace);
    }
    workspace = path.resolve(workspace);
    if (input.addDirs !== undefined) {
      if (!Array.isArray(input.addDirs)) throw new BridgeError('bridge/invalid', 'addDirs must be an array of directory paths');
      addDirs = input.addDirs.map(dir => {
        const cleaned = nonEmptyString('addDirs entry', dir);
        if (!fs.existsSync(cleaned)) throw new BridgeError('bridge/invalid', 'addDir does not exist: ' + cleaned);
        return path.resolve(cleaned);
      });
    }
    const model = nonEmptyString('model', input.model);
    const effort = nonEmptyString('effort', input.effort)?.toLowerCase();
    if (effort && !EFFORT_ORDER.includes(effort)) throw new BridgeError('bridge/invalid', 'Unknown effort ' + effort);
    const mode = nonEmptyString('mode', input.mode);
    if (mode && !MODES.includes(mode)) throw new BridgeError('bridge/invalid', 'Unknown mode ' + mode);
    const permission = nonEmptyString('permission', input.permission) ?? 'default';
    if (!PERMISSIONS.includes(permission)) throw new BridgeError('bridge/invalid', 'Unknown permission ' + permission);
    const interaction = nonEmptyString('interaction', input.interaction) ?? 'auto';
    if (!INTERACTIONS.includes(interaction)) throw new BridgeError('bridge/invalid', 'Unknown interaction ' + interaction);
    if (input.sandbox !== undefined && typeof input.sandbox !== 'boolean') {
      throw new BridgeError('bridge/invalid', 'sandbox must be a boolean');
    }
    const sandbox = input.sandbox ?? false;
    const agent = nonEmptyString('agent', input.agent);
    return {
      workspace,
      ...(addDirs?.length ? { addDirs } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
      sandbox,
      permission,
      interaction,
      ...(agent ? { agent } : {}),
    };
  }

  function validateTask(params) {
    for (const key of ['prompt', 'requestId']) {
      if (typeof params[key] !== 'string' || !params[key].trim()) {
        throw new BridgeError('bridge/invalid', key + ' is required');
      }
    }
    if (params.title !== undefined && typeof params.title !== 'string') {
      throw new BridgeError('bridge/invalid', 'Invalid title');
    }
  }

  const own = (client, jobId) => {
    const job = jobs.get(jobId);
    if (!job || job.client !== client) throw new BridgeError('bridge/job', 'Unknown jobId for this client');
    return job;
  };

  function launch(client, params, settings, resumeOf) {
    const existing = [...jobs.values()].find(job => job.client === client && job.requestId === params.requestId);
    if (existing) return existing;
    if (resumeOf && [...jobs.values()].some(job => job.sessionId === resumeOf && !terminal(job.status))) {
      throw new BridgeError('bridge/busy', 'This Antigravity session already has a running task');
    }
    const meta = validateMeta(params.meta);
    const explicitTitle = Boolean(params.title && params.title.trim());
    const job = {
      jobId: 'agy-' + randomUUID(),
      client,
      requestId: params.requestId,
      title: explicitTitle ? params.title.trim() : summary(params.prompt, 48),
      explicitTitle,
      prompt: params.prompt,
      promptSummary: summary(params.prompt, 120),
      status: 'starting',
      createdAt: now(),
      updatedAt: now(),
      settings,
      activity: [],
      ...(meta ? { meta } : {}),
      ...(resumeOf ? { resumeOf, sessionId: resumeOf } : {}),
    };
    jobs.set(job.jobId, job);
    sessionListCache = undefined;
    try {
      runner.start(job);
    } catch (error) {
      job.status = 'failed';
      job.error = error.message;
      job.finishedAt = now();
      job.updatedAt = job.finishedAt;
    }
    changed();
    return job;
  }

  const view = (job, { full = false } = {}) => {
    const {
      prompt, pid, cancelRequested, assistantText, thoughtText, thoughtPhase,
      explicitTitle, needMessageBreak, activity, ...rest
    } = job;
    return {
      ...rest,
      activity: full ? activity : activity.slice(-12),
      ...(full ? { prompt } : {}),
    };
  };

  const waitChange = ms => new Promise(resolve => {
    const done = () => { clearTimeout(timer); changes.off('change', done); resolve(); };
    const timer = setTimeout(done, Math.max(0, ms));
    changes.once('change', done);
  });

  const methods = {
    health: async () => ({
      version: VERSION,
      protocol: PROTOCOL,
      pid: process.pid,
      active: [...jobs.values()].filter(job => !terminal(job.status)).length,
      agyVersion: getVersion(),
      capabilities: CAPABILITIES,
    }),

    catalog: async params => getCatalog(Boolean(params?.refresh)),
    quota: async () => {
      try { return await runner.quota(); }
      catch { throw new BridgeError('antigravity/quota-unavailable', 'Antigravity usage unavailable'); }
    },

    sessions: async params => {
      const client = params.client === undefined ? undefined : clientOf(params);
      const acpList = await getAcpSessions(Boolean(params?.refresh));
      const merged = new Map();
      for (const item of acpList) {
        merged.set(item.sessionId, {
          sessionId: item.sessionId,
          workspace: item.workspace,
          title: item.title,
          updatedAt: item.updatedAt,
          originator: 'antigravity',
        });
      }
      for (const [sessionId, meta] of sessionStore.entries()) {
        const base = merged.get(sessionId) ?? { sessionId };
        merged.set(sessionId, {
          ...base,
          workspace: meta.settings?.workspace ?? base.workspace,
          title: base.title || meta.title,
          createdAt: meta.createdAt,
          updatedAt: base.updatedAt || meta.updatedAt,
          originator: meta.originator ?? 'antigravity-bridge',
          client: meta.client,
          settings: meta.settings,
        });
      }
      const activeBySession = new Map();
      for (const job of jobs.values()) {
        if (!terminal(job.status) && job.sessionId) activeBySession.set(job.sessionId, job.jobId);
      }
      let items = [...merged.values()].map(item => ({
        ...item,
        ...(activeBySession.has(item.sessionId) ? { activeJobId: activeBySession.get(item.sessionId) } : {}),
      }));
      if (params.bridgeOnly) items = items.filter(item => item.originator === 'antigravity-bridge');
      if (client && params.bridgeOnly) items = items.filter(item => item.client === client);
      if (params.workspace) {
        const target = path.resolve(params.workspace).toLowerCase();
        items = items.filter(item => item.workspace && path.resolve(item.workspace).toLowerCase() === target);
      }
      if (params.query) {
        const needle = String(params.query).toLowerCase();
        items = items.filter(item => `${item.title ?? ''} ${item.workspace ?? ''} ${item.sessionId}`.toLowerCase().includes(needle));
      }
      items.sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')));
      const limit = Math.max(1, Math.min(Number(params.limit ?? 20) || 20, 200));
      return { sessions: items.slice(0, limit) };
    },

    start: async params => {
      const client = clientOf(params);
      validateTask(params);
      return view(launch(client, params, resolveStartSettings(params)));
    },

    resume: async params => {
      const client = clientOf(params);
      validateTask(params);
      const sessionId = nonEmptyString('sessionId', params.sessionId);
      if (!sessionId) throw new BridgeError('bridge/invalid', 'sessionId is required');
      const stored = sessionStore.get(sessionId);
      let workspace = stored?.settings?.workspace;
      if (!workspace) {
        const acpList = await getAcpSessions(true);
        workspace = acpList.find(item => item.sessionId === sessionId)?.workspace;
      }
      if (!workspace && params.workspace) workspace = nonEmptyString('workspace', params.workspace);
      if (!workspace || !fs.existsSync(workspace)) {
        throw new BridgeError('bridge/workspace', 'Could not resolve an existing workspace for session ' + sessionId);
      }
      const interaction = nonEmptyString('interaction', params.interaction) ?? 'auto';
      if (!INTERACTIONS.includes(interaction)) throw new BridgeError('bridge/invalid', 'Unknown interaction ' + interaction);
      const settings = {
        ...(stored?.settings ?? {}),
        workspace: path.resolve(workspace),
        sandbox: Boolean(stored?.settings?.sandbox),
        permission: stored?.settings?.permission ?? 'default',
        interaction,
      };
      return view(launch(client, params, settings, sessionId));
    },

    list: async params => {
      const client = clientOf(params);
      return { cursor, jobs: [...jobs.values()].filter(job => job.client === client).map(job => view(job)) };
    },

    status: async params => view(own(clientOf(params), params.jobId), { full: true }),

    wait: async params => {
      const client = clientOf(params);
      const ids = params.jobIds?.length
        ? params.jobIds
        : [...jobs.values()].filter(job => job.client === client && !terminal(job.status)).map(job => job.jobId);
      for (const id of ids) own(client, id);
      const deadline = clock() + Math.max(0, Math.min(params.timeoutMs ?? 45000, 50000));
      const hasEnded = () => ids.some(id => terminal(jobs.get(id).status));
      const hasWaiting = () => ids.some(id => waiting(jobs.get(id).status));
      while (ids.length && !hasEnded() && !hasWaiting() && clock() < deadline) {
        await waitChange(deadline - clock());
      }
      const reason = !ids.length ? 'no-active-jobs' : hasEnded() ? 'ended' : hasWaiting() ? 'waiting' : 'timeout';
      return {
        cursor,
        reason,
        jobs: ids.map(id => {
          const job = jobs.get(id);
          return view(job, { full: terminal(job.status) || waiting(job.status) });
        }),
      };
    },

    events: async params => {
      const client = clientOf(params);
      const deadline = clock() + Math.max(0, Math.min(params.timeoutMs ?? 25000, 50000));
      while (params.afterCursor === cursor && clock() < deadline) await waitChange(deadline - clock());
      return { cursor, jobs: [...jobs.values()].filter(job => job.client === client).map(job => view(job)) };
    },

    steer: async params => {
      const job = own(clientOf(params), params.jobId);
      if (typeof params.prompt !== 'string' || !params.prompt.trim()) {
        throw new BridgeError('bridge/invalid', 'prompt is required');
      }
      await runner.steer(job, params.prompt);
      return view(job);
    },

    respond: async params => {
      const job = own(clientOf(params), params.jobId);
      runner.respond(job, params);
      return view(job, { full: true });
    },

    cancel: async params => {
      const job = own(clientOf(params), params.jobId);
      if (!terminal(job.status)) {
        runner.cancel(job);
        changed();
      }
      return view(job);
    },

    // Removes bridge-side records for ended jobs/sessions owned by this client.
    forget: async params => {
      const client = clientOf(params);
      const jobIds = params.jobIds ?? [];
      const sessionIds = params.sessionIds ?? [];
      if (!Array.isArray(jobIds) || !Array.isArray(sessionIds) || (!jobIds.length && !sessionIds.length)) {
        throw new BridgeError('bridge/invalid', 'Provide non-empty jobIds and/or sessionIds');
      }
      const targets = new Set();
      for (const jobId of jobIds) {
        const job = own(client, jobId);
        if (!terminal(job.status)) throw new BridgeError('bridge/busy', 'Cannot forget an active job: ' + jobId);
        targets.add(jobId);
      }
      const removedSessions = [];
      for (const sessionId of sessionIds) {
        if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
          throw new BridgeError('bridge/invalid', 'Invalid sessionId: ' + sessionId);
        }
        const related = [...jobs.values()].filter(job => job.sessionId === sessionId);
        if (related.some(job => !terminal(job.status))) {
          throw new BridgeError('bridge/busy', 'Cannot forget a session with an active job: ' + sessionId);
        }
        for (const job of related) {
          if (job.client === client) targets.add(job.jobId);
        }
        const stored = sessionStore.get(sessionId);
        const othersRemain = related.some(job => job.client !== client);
        if (stored && stored.client === client && !othersRemain) {
          sessionStore.delete(sessionId);
          removedSessions.push(sessionId);
        }
      }
      const removedJobs = [];
      for (const jobId of targets) {
        jobs.delete(jobId);
        fs.rmSync(path.join(state, 'jobs', jobId), { recursive: true, force: true });
        removedJobs.push(jobId);
      }
      if (removedJobs.length || removedSessions.length) changed();
      return { removedJobs, removedSessions };
    },

    delete: async () => {
      throw new BridgeError(
        'antigravity/unsupported',
        'agy acp does not expose session/delete. Use "forget" to remove bridge job records without touching Antigravity storage.',
      );
    },

    open: async () => {
      throw new BridgeError(
        'bridge/open',
        'Opening Antigravity CLI/ACP sessions in Antigravity Desktop App is not supported. View the task in the calling app.',
      );
    },
  };

  function cleanup() {
    const cutoff = clock() - RETAIN_DAYS * 86400000;
    const counts = new Map();
    for (const job of [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
      if (!terminal(job.status)) continue;
      const count = (counts.get(job.client) ?? 0) + 1;
      counts.set(job.client, count);
      if (Date.parse(job.finishedAt ?? job.createdAt) < cutoff || count > RETAIN_PER_CLIENT) {
        jobs.delete(job.jobId);
        fs.rmSync(path.join(state, 'jobs', job.jobId), { recursive: true, force: true });
      }
    }
    save();
  }

  const ticker = setInterval(() => { if (runner.poll([...jobs.values()])) changed(); }, 500);
  const sweeper = setInterval(cleanup, 3600000);
  cleanup();

  return {
    methods,
    active: () => [...jobs.values()].some(job => !terminal(job.status)),
    runnerChanged: changed,
    recordSession,
    close() {
      clearInterval(ticker);
      clearInterval(sweeper);
      clearTimeout(saveTimer);
      runner.close?.();
      saveNow();
    },
  };
}

// One service per state folder, on 127.0.0.1 with a bearer token kept in service.json.
export async function serve({ state = STATE } = {}) {
  fs.mkdirSync(state, { recursive: true });
  const lock = net.createServer();
  const lockPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\antigravity-bridge-' + createHash('sha256').update(path.resolve(state).toLowerCase()).digest('hex').slice(0, 16)
    : path.join(state, 'service.lock');
  try {
    await new Promise((resolve, reject) => {
      lock.once('error', reject);
      lock.listen(lockPath, resolve);
    });
  } catch {
    return null;
  }

  const infoFile = path.join(state, 'service.json');
  const previous = readJson(infoFile, {});
  const token = previous.token || randomBytes(24).toString('hex');
  const service = createService({ state });
  const instanceId = randomUUID();
  let baseUrl;
  let lastCall = Date.now();

  const authorized = header => {
    const expected = Buffer.from('Bearer ' + token);
    const given = Buffer.from(String(header ?? ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const server = http.createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    if (request.headers.host !== new URL(baseUrl).host) {
      response.writeHead(403);
      return response.end('{"error":{"message":"Forbidden host"}}');
    }
    if (request.headers.origin) {
      response.writeHead(403);
      return response.end('{"error":{"message":"Browser requests are not accepted"}}');
    }
    if (!authorized(request.headers.authorization)) {
      response.writeHead(401);
      return response.end('{"error":{"message":"Unauthorized"}}');
    }
    if (request.url !== '/api' || request.method !== 'POST') {
      response.writeHead(404);
      return response.end('{"error":{"message":"Not found"}}');
    }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4 * 1024 * 1024) throw new BridgeError('bridge/size', 'Request too large');
      }
      const call = JSON.parse(body);
      lastCall = Date.now();
      if (call.method === 'shutdown') {
        if (service.active()) throw new BridgeError('bridge/busy', 'Jobs are running');
        response.end('{"result":{"stopping":true}}');
        service.close();
        lock.close();
        server.close();
        setTimeout(() => process.exit(0), 50);
        return;
      }
      if (!Object.hasOwn(service.methods, call.method)) {
        throw new BridgeError('bridge/method', 'Unknown method ' + call.method);
      }
      const result = call.method === 'health'
        ? { ...await service.methods.health(), instanceId }
        : await service.methods[call.method](call.params ?? {});
      response.end(JSON.stringify({ result }));
    } catch (error) {
      response.end(JSON.stringify({ error: { code: error.code ?? 'bridge/error', message: error.message } }));
    }
  });

  const listen = port => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  try { await listen(Number(previous.url ? new URL(previous.url).port : 0)); }
  catch { await listen(0); }

  baseUrl = 'http://127.0.0.1:' + server.address().port;
  atomic(infoFile, {
    url: baseUrl,
    token,
    pid: process.pid,
    instanceId,
    version: VERSION,
    protocol: PROTOCOL,
    startedAt: now(),
  });

  const idleTimer = setInterval(() => {
    if (!service.active() && Date.now() - lastCall > 86400000) {
      service.close();
      lock.close();
      server.close();
      process.exit(0);
    }
  }, 600000).unref();
  server.once('close', () => {
    clearInterval(idleTimer);
    lock.close();
  });

  console.error('antigravity bridge ready at ' + baseUrl);
  return {
    url: baseUrl,
    service,
    server,
    close() {
      service.close();
      server.close();
      lock.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!await serve()) process.exit(0);
}
