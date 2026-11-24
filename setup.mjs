// Installs this checkout as the machine's Antigravity bridge runtime:
// ~/.antigravity-bridge/runtime/<version>/, named by install.json. Callers load
// lib/client.mjs from there, so a checkout can move or change without breaking them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ROOT, STATE, VERSION, PROTOCOL, atomic, readJson } from './lib/common.mjs';
import { findAgy, agyVersion } from './lib/antigravity.mjs';

const exe = findAgy();
const cliVersion = agyVersion(() => exe);

fs.mkdirSync(STATE, { recursive: true });
if (process.platform === 'win32' && !process.env.ANTIGRAVITY_BRIDGE_STATE_DIR) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'lib/protect-state.ps1'), '-Path', STATE],
    { windowsHide: true, stdio: 'pipe' },
  );
  if (result.status !== 0) {
    throw new Error('Could not protect the bridge state folder: ' + (result.stderr?.toString() || 'unknown error'));
  }
}

const runtime = path.resolve(STATE, 'runtime');
fs.mkdirSync(runtime, { recursive: true });
if (fs.realpathSync(runtime).toLowerCase() !== runtime.toLowerCase()) {
  throw new Error('Unexpected Bridge runtime directory');
}

const installFile = path.join(STATE, 'install.json');
const previous = readJson(installFile, {});
const versionRoot = path.join(runtime, VERSION);
const target = fs.existsSync(versionRoot) ? `${versionRoot}-${randomUUID()}` : versionRoot;
const staging = `${target}.staging-${randomUUID()}`;

function removeRuntime(folder) {
  if (!fs.existsSync(folder)) return;
  if (path.dirname(folder) !== runtime || fs.realpathSync(folder).toLowerCase() !== folder.toLowerCase()) {
    throw new Error('Unexpected runtime cleanup path');
  }
  fs.rmSync(folder, { recursive: true, force: true });
}

try {
  for (const entry of ['lib', 'service', 'docs', 'package.json', 'README.md']) {
    if (fs.existsSync(path.join(ROOT, entry))) {
      fs.cpSync(path.join(ROOT, entry), path.join(staging, entry), { recursive: true });
    }
  }
  fs.renameSync(staging, target);
  atomic(installFile, {
    version: VERSION,
    protocol: PROTOCOL,
    root: target,
    agyVersion: cliVersion,
    installedAt: new Date().toISOString(),
  });
} finally {
  removeRuntime(staging);
}

// Keep this runtime and the one before it; a running service may still use that.
const keep = new Set([path.basename(target), previous.root && path.basename(previous.root)]);
for (const name of fs.readdirSync(runtime)) {
  if (!keep.has(name) && /^\d+\.\d+\.\d+(?:-[0-9a-f-]{36})?$/i.test(name)) {
    removeRuntime(path.join(runtime, name));
  }
}

// Stop an idle running service so the new copy takes over cleanly.
let restarted = false;
const info = readJson(path.join(STATE, 'service.json'), null);
if (info?.url) {
  try {
    const reply = await (await fetch(info.url + '/api', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' },
      body: '{"method":"shutdown"}',
      signal: AbortSignal.timeout(3000),
    })).json();
    restarted = !reply.error;
  } catch {}
}
if (restarted) await new Promise(resolve => setTimeout(resolve, 500));

const { connect } = await import(pathToFileURL(path.join(target, 'lib/client.mjs')).href);
const bridge = await connect();
console.log(JSON.stringify({
  installed: target,
  version: bridge.version,
  protocol: bridge.protocol,
  agyVersion: cliVersion,
  agyPath: exe,
  restarted,
}));
