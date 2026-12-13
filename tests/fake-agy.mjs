// Stands in for `agy` CLI (`--version`, `models`, `agents`, and `acp` JSON-RPC 2.0 over stdio).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const sub = argv[0];

if (sub === '--version') {
  process.stdout.write((process.env.FAKE_AGY_VERSION ?? '1.5.30') + '\n');
  process.exit(0);
}

if (sub === 'usage' || sub === '-p') {
  if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') process.exit(1);
  const groups = [{ name: 'Gemini', buckets: [{ window: 'weekly', remaining_fraction: 0.94 }] }];
  process.stdout.write(JSON.stringify(sub === 'usage'
    ? { groups, email: 'hidden@example.com' }
    : { num_turns: 0, command: { name: 'usage', data: { groups } } }));
  process.exit(0);
}

if (sub === 'models') {
  process.stdout.write([
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n') + '\n');
  process.exit(0);
}

if (sub === 'agents') {
  process.stdout.write('code-reviewer\tReviews diffs carefully\n');
  process.exit(0);
}

if (sub !== 'acp') {
  process.stderr.write('Unknown subcommand: ' + sub + '\n');
  process.exit(1);
}

// Parse ACP CLI launch flags so tests can assert they were passed properly.
const launchFlags = {
  sandbox: argv.includes('--sandbox'),
  bypass: argv.includes('--dangerously-skip-permissions'),
  agent: undefined,
  addDirs: [],
  appDataDir: undefined,
};
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === '--agent' && argv[i + 1]) launchFlags.agent = argv[++i];
  else if (argv[i] === '--add-dir' && argv[i + 1]) launchFlags.addDirs.push(argv[++i]);
  else if (argv[i] === '--app-data-dir' && argv[i + 1]) launchFlags.appDataDir = argv[++i];
}

const storeFile = process.env.FAKE_AGY_STORE;
const loadStore = () => {
  if (!storeFile || !fs.existsSync(storeFile)) return { sessions: {} };
  return JSON.parse(fs.readFileSync(storeFile, 'utf8'));
};
const saveStore = data => {
  if (!storeFile) return;
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  fs.writeFileSync(storeFile, JSON.stringify(data, null, 2));
};

const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const notifyUpdate = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });

let currentSessionId = null;
let currentModel = 'gemini-4-neon';
let currentEffort = 'high';
let currentMode = 'default';
let clientInteractive = false;
let activePrompt = null; // { id, sessionId, cancelled, steerIds: [] }
let pendingServerReq = null; // { id, resolve }
let serverReqSeq = 0;

function makeConfigOptions() {
  const opts = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
    },
  ];
  if (currentModel === 'gemini-4-neon') {
    opts.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    });
  } else if (currentModel === 'gemini-4-hydrogen') {
    opts.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    });
  }
  opts.push({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: currentMode,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ],
  });
  return opts;
}

function askClient(method, params) {
  return new Promise(resolve => {
    const id = String(++serverReqSeq); // String id just like real agy acp!
    pendingServerReq = { id, resolve };
    send({ id, method, params });
  });
}

function finishPrompt(promptState, text, stopReason = 'end_turn') {
  if (!promptState) return;
  if (text) {
    const mid = Math.max(1, Math.floor(text.length / 2));
    notifyUpdate(promptState.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(0, mid) } });
    if (mid < text.length) {
      notifyUpdate(promptState.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(mid) } });
    }
  }
  notifyUpdate(promptState.sessionId, { sessionUpdate: 'usage_update', used: 1200, size: 1048576 });
  const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cachedWriteTokens: 0, thoughtTokens: 15, totalTokens: 120 };
  send({ id: promptState.id, result: { stopReason, usage } });
  for (const sid of promptState.steerIds) {
    send({ id: sid, result: { stopReason, usage: { inputTokens: 30, outputTokens: 10, cachedReadTokens: 80, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 160 } } });
  }
  if (activePrompt === promptState) activePrompt = null;
}

const handlers = {
  initialize(params) {
    clientInteractive = Boolean(params?.clientCapabilities?.elicitation?.form);
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
      },
      agentInfo: { name: 'Fake Antigravity ACP Server', version: '1.5.16' },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
    };
  },

  'session/list'() {
    const store = loadStore();
    return { sessions: Object.values(store.sessions) };
  },

  'session/new'(params) {
    currentSessionId = randomUUID();
    currentModel = 'gemini-4-neon';
    currentEffort = 'high';
    currentMode = 'default';
    const store = loadStore();
    const encodedCwd = '/' + String(params.cwd || '').replace(/\\/g, '/').replace(/^([a-zA-Z]):/, (_, d) => d + '%3A').replace(/ /g, '%20');
    store.sessions[currentSessionId] = {
      sessionId: currentSessionId,
      cwd: encodedCwd,
      title: 'New Fake Session',
      updatedAt: new Date().toISOString(),
    };
    saveStore(store);
    return { sessionId: currentSessionId, configOptions: makeConfigOptions() };
  },

  'session/resume'(params) {
    const store = loadStore();
    if (!store.sessions[params.sessionId]) {
      throw { code: -32602, message: 'Unknown session ' + params.sessionId };
    }
    currentSessionId = params.sessionId;
    // Deliberately reset config options to defaults, matching real agy acp behavior!
    currentModel = 'gemini-4-neon';
    currentEffort = 'high';
    currentMode = 'default';
    return { sessionId: currentSessionId, configOptions: makeConfigOptions() };
  },

  'session/set_config_option'(params) {
    if (params.configId === 'model') {
      currentModel = params.value;
      // Switching model resets thought_level to high (if supported), matching real agy acp!
      currentEffort = ['gemini-4-neon', 'gemini-4-hydrogen'].includes(currentModel) ? 'high' : undefined;
    } else if (params.configId === 'thought_level') {
      currentEffort = params.value;
    } else if (params.configId === 'mode') {
      currentMode = params.value;
    }
    const configOptions = makeConfigOptions();
    notifyUpdate(params.sessionId, { sessionUpdate: 'config_option_update', configOptions });
    return { configOptions };
  },

  'session/close'() {
    return {};
  },
};

async function handlePrompt(id, params) {
  const text = (params.prompt ?? []).map(block => block.text ?? '').join('');
  if (activePrompt) {
    // Mid-turn steer!
    activePrompt.steerIds.push(id);
    const target = activePrompt;
    setTimeout(() => {
      if (target.cancelled) return;
      finishPrompt(target, 'steered: ' + text.trim(), 'end_turn');
    }, 30);
    return;
  }

  const promptState = { id, sessionId: params.sessionId, cancelled: false, steerIds: [] };
  activePrompt = promptState;

  if (text.includes('authfail')) {
    activePrompt = null;
    send({ id, error: { code: -32000, message: 'Authentication required' } });
    return;
  }
  if (text.includes('fail')) {
    activePrompt = null;
    send({ id, error: { code: -32603, message: 'fake failure' } });
    return;
  }

  notifyUpdate(params.sessionId, { sessionUpdate: 'session_info_update', title: 'Auto Title: ' + text.slice(0, 24) });
  notifyUpdate(params.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about request...' } });
  notifyUpdate(params.sessionId, {
    sessionUpdate: 'plan',
    entries: [{ content: 'Inspect state', status: 'completed', priority: 'high' }, { content: 'Answer user', status: 'in_progress' }],
  });
  const metaJson = JSON.stringify({ model: currentModel, effort: currentEffort, mode: currentMode, flags: launchFlags, interactive: clientInteractive });
  notifyUpdate(params.sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_meta',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    title: 'echo ' + metaJson,
    rawInput: { CommandLine: 'echo ' + metaJson },
  });
  notifyUpdate(params.sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_meta',
    name: 'run_command',
    kind: 'execute',
    status: 'completed',
    title: 'echo ' + metaJson,
    rawInput: { CommandLine: 'echo ' + metaJson },
    rawOutput: { output: metaJson, exit_code: 0 },
  });
  // Unrelated session update should be ignored by bridge.
  notifyUpdate('other-session-id', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WRONG SESSION' } });

  if (text.includes('slow')) {
    return; // Wait for steer or session/cancel.
  }

  if (text.includes('approve')) {
    notifyUpdate(params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_perm',
      name: 'run_command',
      kind: 'execute',
      status: 'pending',
      title: 'echo dangerous',
      rawInput: { CommandLine: 'echo dangerous' },
    });
    const reply = await askClient('session/request_permission', {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'call_perm',
        name: 'run_command',
        kind: 'execute',
        status: 'pending',
        title: 'echo dangerous',
        rawInput: { CommandLine: 'echo dangerous' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    if (promptState.cancelled) return;
    const outcome = reply?.outcome?.outcome === 'selected' ? reply.outcome.optionId : (reply?.outcome?.outcome ?? 'unknown');
    finishPrompt(promptState, 'permission:' + outcome, 'end_turn');
    return;
  }

  if (text.includes('ask')) {
    const reply = await askClient('elicitation/create', {
      sessionId: params.sessionId,
      toolCallId: 'call_ask',
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Pick color', oneOf: [{ const: '1', title: 'Blue' }, { const: '2', title: 'Red' }] },
        },
      },
    });
    if (promptState.cancelled) return;
    const picked = reply?.action === 'accept' ? (reply.content?.q1 ?? 'empty') : (reply?.action ?? 'none');
    finishPrompt(promptState, 'question:' + picked, 'end_turn');
    return;
  }

  setImmediate(() => {
    if (!promptState.cancelled) finishPrompt(promptState, 'answer: ' + text.trim(), 'end_turn');
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  // Response to server-initiated request (permission/elicitation)
  if (msg.method === undefined && msg.id !== undefined) {
    if (pendingServerReq && String(pendingServerReq.id) === String(msg.id)) {
      const done = pendingServerReq.resolve;
      pendingServerReq = null;
      done(msg.result ?? {});
    }
    return;
  }
  if (msg.method === 'session/cancel') {
    if (pendingServerReq) {
      const done = pendingServerReq.resolve;
      pendingServerReq = null;
      done({ outcome: { outcome: 'cancelled' }, action: 'cancel' });
    }
    if (activePrompt) {
      activePrompt.cancelled = true;
      finishPrompt(activePrompt, '', 'cancelled');
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    handlePrompt(msg.id, msg.params ?? {});
    return;
  }
  if (msg.id === undefined) return;
  try {
    if (!Object.hasOwn(handlers, msg.method)) throw { code: -32601, message: 'Method not found: ' + msg.method };
    send({ id: msg.id, result: handlers[msg.method](msg.params ?? {}) });
  } catch (error) {
    send({ id: msg.id, error: { code: error.code ?? -32603, message: error.message ?? 'internal error' } });
  }
});
rl.on('close', () => process.exit(0));
