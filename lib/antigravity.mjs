import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { VERSION, BridgeError, summary, now, terminal, readJson } from './common.mjs';
import { agyQuota, usageArgs } from './quota.mjs';

export const MODES = ['default', 'accept-edits', 'auto', 'plan'];
export const PERMISSIONS = ['default', 'bypass'];
export const INTERACTIONS = ['auto', 'interactive'];
export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const geminiDir = () => process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), '.gemini');
const appDataRelDir = override => override || process.env.ANTIGRAVITY_BRIDGE_APP_DATA_DIR || 'antigravity-cli';

// Finds the Antigravity CLI (`agy`) binary: explicit env override, PATH, or default install folder.
export function findAgy() {
  if (process.env.ANTIGRAVITY_BRIDGE_AGY) return process.env.ANTIGRAVITY_BRIDGE_AGY;
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    for (const name of process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']) {
      const file = path.join(directory, name);
      if (directory && fs.existsSync(file)) return file;
    }
  }
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')]
    : [path.join(os.homedir(), '.local', 'bin', 'agy')];
  for (const file of candidates) {
    if (file && fs.existsSync(file)) return file;
  }
  throw new BridgeError(
    'antigravity/missing',
    'Antigravity CLI (agy) was not found. Install it from https://antigravity.google/docs/getting-started or set ANTIGRAVITY_BRIDGE_AGY.',
  );
}

export function agyVersion(binary = findAgy, prefix = [], env) {
  try {
    const out = execFileSync(binary(), [...prefix, '--version'], {
      encoding: 'utf8', windowsHide: true, timeout: 10000, env: cliEnv(env),
    }).trim();
    const match = out.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
    return match ? match[1] : out || 'unknown';
  } catch (error) {
    throw new BridgeError('antigravity/version', 'Could not read Antigravity CLI version: ' + error.message);
  }
}

// ACP returns Windows cwds either as "/C:/path" or URI-encoded "/d%3A/Agents%20Space/...".
export function normalizeAcpCwd(raw) {
  if (!raw || typeof raw !== 'string') return undefined;
  let text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith('file://')) {
    try { text = fileURLToPath(text); } catch { text = text.replace(/^file:\/\//, ''); }
  }
  try { text = decodeURIComponent(text); } catch {}
  if (/^\/[a-zA-Z]:/.test(text)) text = text.slice(1);
  if (/^[a-zA-Z]:/.test(text)) text = text[0].toUpperCase() + text.slice(1);
  return path.resolve(text);
}

export function cliSettings(appDataDir) {
  const file = path.join(geminiDir(), appDataRelDir(appDataDir), 'settings.json');
  try { return readJson(file, {}); } catch { return {}; }
}

// Antigravity projects configured under ~/.gemini/config/projects/*.json.
export function projectList() {
  const dir = path.join(geminiDir(), 'config', 'projects');
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return { projects: [], defaultProject: undefined }; }
  const projects = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    let project;
    try { project = readJson(path.join(dir, name), null); } catch { continue; }
    if (!project?.id || project.sidecar) continue;
    const roots = (project.projectResources?.resources ?? [])
      .map(resource => normalizeAcpCwd(resource?.folderUri))
      .filter(Boolean);
    if (!roots.length) continue;
    projects.push({ id: project.id, name: project.name || path.basename(roots[0]), root: roots[0], roots });
  }
  projects.sort((a, b) => a.name.localeCompare(b.name));
  return { projects, defaultProject: projects[0]?.id };
}

// Groups `agy models` tab-separated slug lines into base models matching ACP configOptions.
export function parseModelList(text) {
  const raw = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('\t')) continue;
    const [id, ...rest] = trimmed.split('\t');
    const slug = id.trim();
    const label = rest.join('\t').trim() || slug;
    if (!slug || /\s/.test(slug)) continue;
    raw.push({ slug, label });
  }
  const groups = new Map();
  const order = [];
  for (const item of raw) {
    const match = item.slug.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
    const baseId = match ? match[1] : item.slug;
    const effort = match ? match[2].toLowerCase() : undefined;
    const baseName = match ? item.label.replace(/\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim() : item.label;
    if (!groups.has(baseId)) {
      groups.set(baseId, { baseId, baseName, items: [] });
      order.push(baseId);
    }
    groups.get(baseId).items.push({ ...item, effort });
  }
  return order.map(key => {
    const group = groups.get(key);
    const withEffort = group.items.filter(item => item.effort);
    if (group.items.length > 1 && withEffort.length === group.items.length) {
      const seen = [...new Set(withEffort.map(item => item.effort))];
      const efforts = seen.sort((a, b) => {
        const ai = EFFORT_ORDER.indexOf(a);
        const bi = EFFORT_ORDER.indexOf(b);
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
      });
      return {
        id: group.baseId,
        name: group.baseName || group.baseId,
        efforts,
        defaultEffort: withEffort[0].effort,
      };
    }
    const only = group.items[0];
    return { id: only.slug, name: only.label, efforts: [] };
  });
}

export function parseAgentList(text) {
  const agents = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^no\s+agents/i.test(trimmed) || /^available\s+agents/i.test(trimmed)) continue;
    if (trimmed.includes('\t')) {
      const [id, ...rest] = trimmed.split('\t');
      if (id.trim()) agents.push({ id: id.trim(), name: id.trim(), description: rest.join('\t').trim() || undefined });
      continue;
    }
    const match = trimmed.match(/^([a-zA-Z0-9_.-]+)(?:\s{2,}|\s+[-:]\s+)(.+)$/);
    if (match) agents.push({ id: match[1], name: match[1], description: match[2].trim() });
    else if (/^[a-zA-Z0-9_.-]+$/.test(trimmed)) agents.push({ id: trimmed, name: trimmed });
  }
  return agents;
}

const cliEnv = env => ({ ...process.env, ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });

function execText(exe, args, { env, timeout = 20000, cwd, maxBuffer } = {}) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { encoding: 'utf8', windowsHide: true, timeout, env: cliEnv(env), cwd, maxBuffer }, (error, stdout, stderr) => {
      if (error) reject(new BridgeError('antigravity/cli', (stderr || error.message).trim()));
      else resolve(stdout);
    });
  });
}

async function fetchQuota({ binary, prefix, env, appDataDir }) {
  const exe = binary();
  const options = { env, cwd: os.homedir(), maxBuffer: 256 * 1024 };
  const version = await execText(exe, [...prefix, '--version'], { ...options, timeout: 3500 });
  const args = usageArgs(version, appDataDir);
  const stdout = await execText(exe, [...prefix, ...args], options);
  const groups = agyQuota(JSON.parse(stdout));
  if (!groups.length) throw new Error('No supported quota windows');
  return { mode: 'subscription', groups };
}

export async function fetchModels({ binary = findAgy, prefix = [], env } = {}) {
  const stdout = await execText(binary(), [...prefix, 'models'], { env });
  return parseModelList(stdout);
}

export async function fetchAgents({ binary = findAgy, prefix = [], env } = {}) {
  try {
    const stdout = await execText(binary(), [...prefix, 'agents'], { env, timeout: 10000 });
    return parseAgentList(stdout);
  } catch { return []; }
}

export function catalog({ models = [], agents = [], appDataDir } = {}) {
  const settings = cliSettings(appDataDir);
  const { projects, defaultProject } = projectList();
  let defaultModel = settings.model || models[0]?.id;
  let defaultEffort;
  if (defaultModel) {
    const byId = models.find(item => item.id === defaultModel);
    const byName = models.find(item => item.name.toLowerCase() === String(defaultModel).toLowerCase());
    const matched = byId ?? byName;
    if (matched) {
      defaultModel = matched.id;
      defaultEffort = matched.defaultEffort;
    } else {
      const split = String(defaultModel).match(/^(.*)-(low|medium|high|xhigh|max)$/i);
      const base = split && models.find(item => item.id === split[1]);
      if (base) {
        defaultModel = base.id;
        defaultEffort = split[2].toLowerCase();
      }
    }
  }
  const defaultMode = MODES.includes(settings.agentMode) ? settings.agentMode : 'default';
  return {
    models,
    agents,
    modes: MODES,
    permissions: PERMISSIONS,
    interactions: INTERACTIONS,
    projects,
    defaults: {
      model: defaultModel,
      effort: defaultEffort,
      mode: defaultMode,
      permission: 'default',
      sandbox: Boolean(settings.enableTerminalSandbox),
      interaction: 'auto',
      project: defaultProject,
    },
  };
}

// ---------- ACP stdio JSON-RPC 2.0 transport ----------

const STREAM_DELTA_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk']);

export function acpClient({ exe, prefix = [], args = ['acp'], env, cwd, stderr = 'ignore', record, interactive = false }) {
  const child = spawn(exe, [...prefix, ...args], {
    cwd,
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...env },
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', stderr],
  });
  const pending = new Map();
  let buffer = '', next = 0, closed = false;
  const client = { pid: child.pid, onNotification() {}, onRequest() {}, onExit() {} };
  const write = message => { if (!closed) child.stdin.write(JSON.stringify(message) + '\n'); };
  const end = reason => {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new BridgeError('antigravity/exited', reason));
    }
    pending.clear();
    client.onExit(reason);
  };
  child.stdin.on('error', () => {});
  child.on('error', error => end(error.message));
  child.on('exit', code => end('Antigravity ACP exited with code ' + code));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      try {
        if (message.method === undefined) {
          const waiter = pending.get(message.id);
          if (!waiter) continue;
          pending.delete(message.id);
          clearTimeout(waiter.timer);
          if (message.error) {
            const rpcCode = message.error.code;
            const code = rpcCode === -32000 ? 'antigravity/auth' : 'antigravity/rpc';
            const text = rpcCode === -32000
              ? 'Antigravity CLI is not signed in. Run "agy" or "agy acp --login" once to authenticate.'
              : (message.error.message || 'Antigravity ACP error');
            waiter.reject(Object.assign(new BridgeError(code, text), { rpcCode, rpcData: message.error.data }));
          } else {
            waiter.resolve(message.result ?? {});
          }
          continue;
        }
        const updateType = message.params?.update?.sessionUpdate;
        if (!STREAM_DELTA_UPDATES.has(updateType)) record?.(line);
        if (message.id === undefined) client.onNotification(message.method, message.params ?? {});
        else client.onRequest(message.id, message.method, message.params ?? {});
      } catch {}
    }
  });
  client.call = (method, params = {}, timeoutMs = 60000) => new Promise((resolve, reject) => {
    if (closed) return reject(new BridgeError('antigravity/exited', 'Antigravity ACP is not running'));
    const id = ++next;
    const timer = timeoutMs > 0
      ? setTimeout(() => { pending.delete(id); reject(new BridgeError('antigravity/timeout', `Antigravity ACP did not answer ${method}`)); }, timeoutMs)
      : null;
    pending.set(id, { resolve, reject, timer });
    write({ jsonrpc: '2.0', id, method, params });
  });
  client.notify = (method, params = {}) => write({ jsonrpc: '2.0', method, params });
  client.respond = (id, result) => write({ jsonrpc: '2.0', id, result });
  client.refuse = (id, message, code = -32601) => write({ jsonrpc: '2.0', id, error: { code, message } });
  client.start = async () => {
    const clientCapabilities = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      ...(interactive ? { elicitation: { form: {} } } : {}),
    };
    return client.call('initialize', {
      protocolVersion: 1,
      clientCapabilities,
      clientInfo: { name: 'antigravity-bridge', version: VERSION },
    });
  };
  client.close = () => {
    if (child.exitCode !== null || child.signalCode) return;
    try { child.stdin.end(); } catch {}
    const timer = setTimeout(() => {
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 2000);
    child.once('exit', () => clearTimeout(timer));
  };
  return client;
}

export async function listAcpSessions({ binary = findAgy, prefix = [], appDataDir, env } = {}) {
  const args = ['acp', ...(appDataDir ? ['--app-data-dir', appDataDir] : [])];
  const client = acpClient({ exe: binary(), prefix, args, env, cwd: os.homedir() });
  try {
    await client.start();
    const reply = await client.call('session/list', {}, 25000);
    return (reply.sessions ?? []).map(item => ({
      sessionId: item.sessionId,
      workspace: normalizeAcpCwd(item.cwd),
      title: item.title || undefined,
      updatedAt: item.updatedAt || undefined,
    }));
  } finally {
    client.close();
  }
}

// ---------- Session config and notification mapping ----------

const ACTIVITY_LIMIT = 60;

function readConfigValues(configOptions = []) {
  const byId = id => configOptions.find(opt => opt.id === id || opt.category === id);
  return {
    model: byId('model')?.currentValue,
    effort: byId('thought_level')?.currentValue,
    mode: byId('mode')?.currentValue,
  };
}

function resolveModelOption(configOptions, requestedModel, requestedEffort) {
  const modelOpt = (configOptions ?? []).find(opt => opt.id === 'model' || opt.category === 'model');
  const options = modelOpt?.options ?? [];
  let model = requestedModel;
  let effort = requestedEffort;
  if (model && options.length) {
    const exact = options.find(opt => opt.value === model);
    if (!exact) {
      const byName = options.find(opt => String(opt.name ?? '').toLowerCase() === model.toLowerCase());
      if (byName) {
        model = byName.value;
      } else {
        const split = model.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
        const base = split && options.find(opt => opt.value === split[1]);
        if (base) {
          model = base.value;
          effort ??= split[2].toLowerCase();
        } else {
          throw new BridgeError('bridge/invalid', `Unknown Antigravity model: ${requestedModel}`);
        }
      }
    }
  }
  return { model, effort };
}

function toolActivityKind(acpKind, name) {
  switch (acpKind) {
    case 'execute': return 'command';
    case 'edit': case 'delete': case 'move': return 'file';
    case 'search': case 'fetch': return 'search';
    case 'read': return 'read';
    case 'think': return 'thinking';
    default:
      if (/command|terminal|shell/i.test(name ?? '')) return 'command';
      if (/write|edit|replace|file/i.test(name ?? '')) return 'file';
      if (/search|grep|find|web/i.test(name ?? '')) return 'search';
      return 'tool';
  }
}

function describeToolUpdate(update) {
  const kind = toolActivityKind(update.kind, update.name);
  const rawInput = update.rawInput ?? update.args ?? {};
  let text = update.title || update.name || 'tool';
  if (kind === 'command' && rawInput.CommandLine) text = summary(rawInput.CommandLine, 140);
  else text = summary(text, 140);
  const entry = {
    kind,
    text,
    toolName: update.name || undefined,
    status: update.status || undefined,
  };
  const exitCode = update.rawOutput?.exit_code ?? update.rawOutput?.exitCode;
  if (typeof exitCode === 'number') entry.exitCode = exitCode;
  const loc = update.locations?.[0]?.path ?? rawInput.Path ?? rawInput.TargetFile;
  if (typeof loc === 'string' && loc) entry.path = loc;
  return entry;
}

export function applySessionUpdate(job, update) {
  if (!update?.sessionUpdate) return { changed: false, chunk: false };
  const at = now();
  const note = entry => {
    const index = entry.id ? job.activity.findIndex(existing => existing.id === entry.id) : -1;
    if (index >= 0) job.activity[index] = entry;
    else job.activity.push(entry);
    if (job.activity.length > ACTIVITY_LIMIT) job.activity.splice(0, job.activity.length - ACTIVITY_LIMIT);
    job.updatedAt = at;
    return { changed: true, chunk: false };
  };

  switch (update.sessionUpdate) {
    case 'session_info_update': {
      let changed = false;
      if (update.title && update.title !== job.sessionTitle) {
        job.sessionTitle = update.title;
        if (!job.explicitTitle) job.title = summary(update.title, 60);
        job.updatedAt = at;
        changed = true;
      }
      return { changed, chunk: false };
    }
    case 'config_option_update': {
      const effective = readConfigValues(update.configOptions);
      if (effective.model) job.settings.model = effective.model;
      if (effective.effort) job.settings.effort = effective.effort;
      else if (update.configOptions && !update.configOptions.some(opt => opt.id === 'thought_level' || opt.category === 'thought_level')) {
        delete job.settings.effort;
      }
      if (effective.mode) job.settings.mode = effective.mode;
      job.updatedAt = at;
      return { changed: true, chunk: false };
    }
    case 'agent_message_chunk': {
      const piece = update.content?.type === 'text' ? (update.content.text ?? '') : '';
      if (!piece) return { changed: false, chunk: false };
      if (job.needMessageBreak && job.assistantText && !job.assistantText.endsWith('\n') && !piece.startsWith('\n')) {
        job.assistantText += '\n\n';
      }
      job.needMessageBreak = false;
      job.assistantText = (job.assistantText ?? '') + piece;
      job.partialResult = job.assistantText;
      job.updatedAt = at;
      return { changed: true, chunk: true };
    }
    case 'agent_thought_chunk': {
      const piece = update.content?.type === 'text' ? (update.content.text ?? '') : '';
      if (!piece) return { changed: false, chunk: false };
      job.thoughtText = (job.thoughtText ?? '') + piece;
      const text = summary(job.thoughtText, 160);
      if (!text) return { changed: false, chunk: false };
      const id = 'thinking:' + (job.thoughtPhase ?? 0);
      const index = job.activity.findIndex(existing => existing.id === id);
      const entry = { at, id, kind: 'thinking', text };
      if (index >= 0) job.activity[index] = entry;
      else job.activity.push(entry);
      if (job.activity.length > ACTIVITY_LIMIT) job.activity.splice(0, job.activity.length - ACTIVITY_LIMIT);
      job.updatedAt = at;
      return { changed: true, chunk: true };
    }
    case 'tool_call':
    case 'tool_call_update': {
      if (update.sessionUpdate === 'tool_call' && job.assistantText) job.needMessageBreak = true;
      job.thoughtText = '';
      job.thoughtPhase = (job.thoughtPhase ?? 0) + 1;
      const entry = describeToolUpdate(update);
      const id = update.toolCallId ? 'tool:' + update.toolCallId : undefined;
      return note({ at, ...(id ? { id } : {}), ...entry });
    }
    case 'plan': {
      const entries = update.entries ?? [];
      job.plan = entries.map(step => ({
        text: summary(step.content ?? step.text ?? '', 120),
        done: step.status === 'completed',
        ...(step.status ? { status: step.status } : {}),
        ...(step.priority ? { priority: step.priority } : {}),
      }));
      return note({ at, id: 'plan', kind: 'plan', text: `${job.plan.filter(step => step.done).length}/${entries.length}` });
    }
    case 'usage_update': {
      if (typeof update.used === 'number' || typeof update.size === 'number') {
        job.contextUsage = { used: update.used ?? 0, size: update.size ?? 0 };
        job.updatedAt = at;
        return { changed: true, chunk: false };
      }
      return { changed: false, chunk: false };
    }
    default:
      return { changed: false, chunk: false };
  }
}

function mergeUsage(existing, raw) {
  if (!raw || typeof raw !== 'object') return existing;
  const prev = existing ?? { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  return {
    input_tokens: prev.input_tokens + (raw.inputTokens ?? 0),
    cached_input_tokens: prev.cached_input_tokens + (raw.cachedReadTokens ?? 0),
    output_tokens: prev.output_tokens + (raw.outputTokens ?? 0),
    reasoning_output_tokens: prev.reasoning_output_tokens + (raw.thoughtTokens ?? 0),
    total_tokens: raw.totalTokens ?? (prev.total_tokens + (raw.inputTokens ?? 0) + (raw.outputTokens ?? 0)),
  };
}

// ---------- Runner (one agy acp process per job) ----------

const STOPPED = 'The bridge service stopped during this run. Resume the session to continue.';
const NO_TURN = 'This task has no running turn to steer. If it has ended, resume its session instead.';

function pickPermissionOption(options = [], decision) {
  const findKind = (...kinds) => {
    for (const kind of kinds) {
      const match = options.find(opt => opt.kind === kind);
      if (match) return match;
    }
    return undefined;
  };
  switch (decision) {
    case 'allow': return findKind('allow_once', 'allow_always') ?? options[0];
    case 'allow_always': return findKind('allow_always', 'allow_once');
    case 'deny': return findKind('reject_once', 'reject_always');
    case 'deny_always': return findKind('reject_always', 'reject_once');
    default: return undefined;
  }
}

export function antigravityRunner({ state, onChange, onSession, binary = findAgy, prefix = [], appDataDir, env } = {}) {
  const live = new Map(); // jobId -> { client, sessionId, inFlightPrompts, pendingRequest, lastStopReason, chunkTimer }
  const folder = job => path.join(state, 'jobs', job.jobId);
  const relAppData = appDataDir ?? process.env.ANTIGRAVITY_BRIDGE_APP_DATA_DIR;

  function buildAcpArgs(settings) {
    const args = ['acp'];
    if (relAppData) args.push('--app-data-dir', relAppData);
    if (settings.sandbox) args.push('--sandbox');
    if (settings.permission === 'bypass') args.push('--dangerously-skip-permissions');
    if (settings.agent) args.push('--agent', settings.agent);
    for (const dir of settings.addDirs ?? []) args.push('--add-dir', dir);
    return args;
  }

  function flushChunkTimer(entry) {
    if (entry?.chunkTimer) {
      clearTimeout(entry.chunkTimer);
      entry.chunkTimer = null;
    }
  }

  function emitNow(entry) {
    flushChunkTimer(entry);
    onChange();
  }

  function emitThrottled(entry) {
    if (entry.chunkTimer) return;
    entry.chunkTimer = setTimeout(() => {
      entry.chunkTimer = null;
      onChange();
    }, 120);
  }

  async function closeGracefully(entry) {
    if (!entry) return;
    flushChunkTimer(entry);
    if (entry.sessionId && !entry.closedSession) {
      entry.closedSession = true;
      try { await entry.client.call('session/close', { sessionId: entry.sessionId }, 2000); } catch {}
    }
    entry.client.close();
  }

  function finish(job, fields = {}) {
    const entry = live.get(job.jobId);
    live.delete(job.jobId);
    flushChunkTimer(entry);
    if (!terminal(job.status)) {
      const doneAt = now();
      delete job.pendingRequest;
      delete job.partialResult;
      Object.assign(job, { finishedAt: doneAt, updatedAt: doneAt }, fields);
      if (job.status === 'completed' && job.result === undefined) job.result = job.assistantText ?? '';
      if (job.sessionId) onSession?.(job);
    }
    delete job.pid;
    closeGracefully(entry);
    onChange();
  }

  function stderrTail(job) {
    try { return fs.readFileSync(path.join(folder(job), 'stderr.txt'), 'utf8').trim().split('\n').slice(-6).join('\n'); }
    catch { return ''; }
  }

  function fail(job, message) {
    if (job.cancelRequested) return finish(job, { status: 'cancelled' });
    finish(job, { status: 'failed', error: message || stderrTail(job) || 'Antigravity ACP stopped unexpectedly' });
  }

  function attachPrompt(job, entry, promise) {
    entry.inFlightPrompts++;
    promise.then(
      reply => {
        if (live.get(job.jobId) !== entry) return;
        entry.inFlightPrompts--;
        if (reply?.usage) job.usage = mergeUsage(job.usage, reply.usage);
        if (reply?.stopReason) entry.lastStopReason = reply.stopReason;
        if (entry.inFlightPrompts > 0) {
          emitNow(entry);
          return;
        }
        if (job.cancelRequested || entry.lastStopReason === 'cancelled') {
          finish(job, { status: 'cancelled', stopReason: entry.lastStopReason ?? 'cancelled' });
        } else {
          finish(job, { status: 'completed', result: job.assistantText ?? '', stopReason: entry.lastStopReason ?? 'end_turn' });
        }
      },
      error => {
        if (live.get(job.jobId) !== entry) return;
        entry.inFlightPrompts--;
        if (job.cancelRequested) {
          if (entry.inFlightPrompts === 0) finish(job, { status: 'cancelled', stopReason: 'cancelled' });
          return;
        }
        fail(job, error?.message || String(error));
      },
    );
  }

  async function applyConfig(entry, client, sessionId, initialOptions, settings, job) {
    entry.configuring = true;
    try {
      let options = initialOptions ?? [];
      const requestedMode = settings.mode;
      const { model, effort } = resolveModelOption(options, settings.model, settings.effort);
      if (model) {
        const current = readConfigValues(options).model;
        if (current !== model) {
          const res = await client.call('session/set_config_option', { sessionId, configId: 'model', value: model });
          if (res?.configOptions) options = res.configOptions;
        }
      }
      if (effort) {
        const thoughtOpt = options.find(opt => opt.id === 'thought_level' || opt.category === 'thought_level');
        if (!thoughtOpt) {
          job.activity.push({ at: now(), kind: 'warning', text: `Model ${model ?? readConfigValues(options).model ?? ''} does not support adjustable effort; ignoring "${effort}"` });
        } else {
          const valid = (thoughtOpt.options ?? []).some(opt => opt.value === effort);
          if (!valid) {
            const allowed = (thoughtOpt.options ?? []).map(opt => opt.value).join(', ');
            throw new BridgeError('bridge/invalid', `Effort "${effort}" is not supported for this model (available: ${allowed || 'none'})`);
          }
          if (thoughtOpt.currentValue !== effort) {
            const res = await client.call('session/set_config_option', { sessionId, configId: thoughtOpt.id, value: effort });
            if (res?.configOptions) options = res.configOptions;
          }
        }
      }
      if (requestedMode) {
        const modeOpt = options.find(opt => opt.id === 'mode' || opt.category === 'mode');
        if (modeOpt && modeOpt.currentValue !== requestedMode) {
          const res = await client.call('session/set_config_option', { sessionId, configId: modeOpt.id, value: requestedMode });
          if (res?.configOptions) options = res.configOptions;
        }
      }
      const effective = readConfigValues(options);
      if (effective.model) settings.model = effective.model;
      if (effective.effort) settings.effort = effective.effort;
      else delete settings.effort;
      if (effective.mode) settings.mode = effective.mode;
    } finally {
      entry.configuring = false;
    }
  }

  async function run(job, client, record) {
    const entry = live.get(job.jobId);
    const settings = job.settings;
    client.onExit = reason => {
      record.end();
      if (live.get(job.jobId) === entry) fail(job, reason);
    };
    client.onRequest = (id, method, params) => {
      if (live.get(job.jobId) !== entry) return;
      if (method === 'session/request_permission') {
        if (settings.interaction !== 'interactive') {
          const deny = pickPermissionOption(params.options, 'deny');
          client.respond(id, deny ? { outcome: { outcome: 'selected', optionId: deny.optionId } } : { outcome: { outcome: 'cancelled' } });
          job.activity.push({ at: now(), kind: 'warning', text: 'Declined permission request (non-interactive): ' + summary(params.toolCall?.title || params.toolCall?.name || 'tool', 120) });
          job.updatedAt = now();
          emitNow(entry);
          return;
        }
        const requestId = 'req-' + randomUUID();
        entry.pendingRequest = { rpcId: id, requestId, kind: 'permission', method, params };
        job.status = 'waiting-approval';
        job.pendingRequest = {
          requestId,
          kind: 'permission',
          method,
          toolCallId: params.toolCall?.toolCallId,
          toolCall: params.toolCall,
          options: params.options ?? [],
          createdAt: now(),
        };
        job.activity.push({ at: now(), kind: 'approval', text: 'Waiting for approval: ' + summary(params.toolCall?.title || params.toolCall?.name || 'tool', 120) });
        job.updatedAt = now();
        emitNow(entry);
        return;
      }
      if (method === 'elicitation/create') {
        if (settings.interaction !== 'interactive') {
          client.respond(id, { action: 'decline' });
          job.activity.push({ at: now(), kind: 'warning', text: 'Declined agent question (non-interactive): ' + summary(params.message || 'question', 120) });
          job.updatedAt = now();
          emitNow(entry);
          return;
        }
        const requestId = 'req-' + randomUUID();
        entry.pendingRequest = { rpcId: id, requestId, kind: 'question', method, params };
        job.status = 'waiting-user';
        job.pendingRequest = {
          requestId,
          kind: 'question',
          method,
          toolCallId: params.toolCallId,
          mode: params.mode ?? 'form',
          message: params.message ?? '',
          requestedSchema: params.requestedSchema,
          createdAt: now(),
        };
        job.activity.push({ at: now(), kind: 'question', text: 'Waiting for user input: ' + summary(params.message || 'question', 120) });
        job.updatedAt = now();
        emitNow(entry);
        return;
      }
      client.refuse(id, 'not supported by antigravity-bridge');
      job.activity.push({ at: now(), kind: 'warning', text: 'Refused unsupported ACP request: ' + method });
      job.updatedAt = now();
      emitNow(entry);
    };
    client.onNotification = (method, params) => {
      if (live.get(job.jobId) !== entry) return;
      if (method !== 'session/update') return;
      if (params.sessionId && entry.sessionId && params.sessionId !== entry.sessionId) return;
      if (entry.configuring && params.update?.sessionUpdate === 'config_option_update') return;
      const { changed, chunk } = applySessionUpdate(job, params.update);
      if (!changed) return;
      if (chunk) emitThrottled(entry);
      else emitNow(entry);
    };

    await client.start();
    const sessionParams = { cwd: settings.workspace, mcpServers: [] };
    const opened = job.resumeOf
      ? await client.call('session/resume', { sessionId: job.resumeOf, ...sessionParams })
      : await client.call('session/new', sessionParams);
    entry.sessionId = job.sessionId = opened.sessionId ?? job.resumeOf;
    await applyConfig(entry, client, entry.sessionId, opened.configOptions, settings, job);
    job.status = 'running';
    job.startedAt ??= now();
    job.updatedAt = now();
    onSession?.(job);
    emitNow(entry);

    // No timeout on session/prompt: complex agent turns can run for many minutes.
    const turnPromise = client.call('session/prompt', {
      sessionId: entry.sessionId,
      prompt: [{ type: 'text', text: job.prompt }],
    }, 0);
    attachPrompt(job, entry, turnPromise);
  }

  return {
    start(job) {
      fs.mkdirSync(folder(job), { recursive: true });
      const record = fs.createWriteStream(path.join(folder(job), 'events.jsonl'), { flags: 'a' });
      const stderr = fs.openSync(path.join(folder(job), 'stderr.txt'), 'a');
      let client;
      try {
        client = acpClient({
          exe: binary(),
          prefix,
          args: buildAcpArgs(job.settings),
          env,
          cwd: job.settings.workspace,
          stderr,
          record: line => record.write(line + '\n'),
          interactive: job.settings.interaction === 'interactive',
        });
      } catch (error) {
        record.end();
        throw error;
      } finally {
        fs.closeSync(stderr);
      }
      const entry = { client, sessionId: job.resumeOf, inFlightPrompts: 0, pendingRequest: null, lastStopReason: null, chunkTimer: null };
      live.set(job.jobId, entry);
      job.pid = client.pid;
      job.status = 'starting';
      run(job, client, record).catch(error => {
        if (live.get(job.jobId) === entry) fail(job, error.message);
      });
      return job;
    },

    poll(jobs) {
      let changed = false;
      for (const job of jobs) {
        if (terminal(job.status) || live.has(job.jobId)) continue;
        delete job.pendingRequest;
        delete job.partialResult;
        Object.assign(job, { status: 'interrupted', error: STOPPED, finishedAt: now(), updatedAt: now() });
        delete job.pid;
        changed = true;
      }
      return changed;
    },

    // Sends a mid-turn steering prompt on the live ACP session.
    async steer(job, text) {
      const entry = live.get(job.jobId);
      if (!entry?.sessionId || job.status !== 'running' || entry.inFlightPrompts <= 0) {
        throw new BridgeError('bridge/not-running', NO_TURN);
      }
      const steerPromise = entry.client.call('session/prompt', {
        sessionId: entry.sessionId,
        prompt: [{ type: 'text', text }],
      }, 0);
      attachPrompt(job, entry, steerPromise);
      job.activity.push({ at: now(), kind: 'steer', text: summary(text, 160) });
      job.updatedAt = now();
      emitNow(entry);
    },

    // Answers a pending interactive permission or question request.
    respond(job, payload) {
      const entry = live.get(job.jobId);
      const pending = entry?.pendingRequest;
      if (!pending || !['waiting-approval', 'waiting-user'].includes(job.status)) {
        throw new BridgeError('bridge/not-waiting', 'This job is not waiting for an approval or user answer');
      }
      if (payload.requestId && payload.requestId !== pending.requestId) {
        throw new BridgeError('bridge/stale-request', 'requestId does not match the active pending request');
      }
      if (pending.kind === 'permission') {
        const options = pending.params?.options ?? [];
        let response;
        let label;
        if (payload.decision === 'cancel') {
          response = { outcome: { outcome: 'cancelled' } };
          label = 'cancelled';
        } else if (typeof payload.optionId === 'string' && payload.optionId.trim()) {
          const match = options.find(opt => opt.optionId === payload.optionId);
          if (!match) throw new BridgeError('bridge/invalid', `Unknown optionId "${payload.optionId}"`);
          response = { outcome: { outcome: 'selected', optionId: match.optionId } };
          label = match.name || match.optionId;
        } else if (typeof payload.decision === 'string') {
          const match = pickPermissionOption(options, payload.decision);
          if (!match) throw new BridgeError('bridge/invalid', `Unsupported permission decision "${payload.decision}"`);
          response = { outcome: { outcome: 'selected', optionId: match.optionId } };
          label = match.name || match.optionId;
        } else {
          throw new BridgeError('bridge/invalid', 'Provide optionId or decision ("allow"|"allow_always"|"deny"|"deny_always"|"cancel")');
        }
        entry.pendingRequest = null;
        delete job.pendingRequest;
        job.status = 'running';
        job.activity.push({ at: now(), kind: 'approval', text: `Approval response: ${label}` });
        job.updatedAt = now();
        entry.client.respond(pending.rpcId, response);
        emitNow(entry);
        return;
      }
      if (pending.kind === 'question') {
        const action = payload.action ?? (payload.content !== undefined ? 'accept' : undefined);
        if (!['accept', 'decline', 'cancel'].includes(action)) {
          throw new BridgeError('bridge/invalid', 'action must be "accept", "decline", or "cancel"');
        }
        if (action === 'accept' && (!payload.content || typeof payload.content !== 'object' || Array.isArray(payload.content))) {
          throw new BridgeError('bridge/invalid', 'content object is required when action is "accept"');
        }
        const response = action === 'accept' ? { action: 'accept', content: payload.content } : { action };
        entry.pendingRequest = null;
        delete job.pendingRequest;
        job.status = 'running';
        job.activity.push({ at: now(), kind: 'question', text: `User response: ${action}` });
        job.updatedAt = now();
        entry.client.respond(pending.rpcId, response);
        emitNow(entry);
      }
    },

    // Unblocks any pending interactive request and sends ACP session/cancel.
    cancel(job) {
      const entry = live.get(job.jobId);
      job.cancelRequested = true;
      if (!entry) return false;
      if (entry.pendingRequest) {
        const pending = entry.pendingRequest;
        entry.pendingRequest = null;
        delete job.pendingRequest;
        if (job.status === 'waiting-approval' || job.status === 'waiting-user') job.status = 'running';
        entry.client.respond(
          pending.rpcId,
          pending.kind === 'permission' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' },
        );
      }
      if (!entry.sessionId || entry.inFlightPrompts <= 0) {
        finish(job, { status: 'cancelled', stopReason: 'cancelled' });
        return true;
      }
      entry.client.notify('session/cancel', { sessionId: entry.sessionId });
      setTimeout(() => {
        if (live.get(job.jobId) === entry) finish(job, { status: 'cancelled', stopReason: 'cancelled' });
      }, 3000);
      return true;
    },

    models: () => fetchModels({ binary, prefix, env }),
    agents: () => fetchAgents({ binary, prefix, env }),
    version: () => agyVersion(binary, prefix, env),
    quota: () => fetchQuota({ binary, prefix, env, appDataDir: relAppData }),
    sessions: () => listAcpSessions({ binary, prefix, appDataDir: relAppData, env }),

    close() {
      for (const entry of live.values()) {
        flushChunkTimer(entry);
        entry.client.close();
      }
      live.clear();
    },
  };
}
