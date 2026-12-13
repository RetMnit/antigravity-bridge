# Antigravity Bridge

A local service that lets agents and desktop apps delegate work to Google Antigravity through `agy acp` (Agent Client Protocol). Callers can start or resume sessions, steer running turns, cancel cleanly, watch real-time progress, and optionally handle interactive tool permission prompts and agent questions.

Bridge runs use Antigravity CLI's storage (`~/.gemini/antigravity-cli/`), keeping background tasks isolated from the Antigravity Desktop App sidebar while reusing your existing Antigravity login and `~/.gemini/config/` projects, rules, skills and MCP setup.

## Install

Needs Windows (or Node.js 22+ host), Node.js 22+, and Antigravity CLI (`agy`) installed and signed in (`irm https://antigravity.google/cli/install.ps1 | iex`, or set `ANTIGRAVITY_BRIDGE_AGY`).

```bash
git clone https://github.com/RetMnit/antigravity-bridge.git
cd antigravity-bridge
node setup.mjs
```

Setup verifies the installed `agy` CLI, protects `~/.antigravity-bridge`, installs the runtime into `~/.antigravity-bridge/runtime/<version>`, writes `install.json`, and starts the service.

## Use

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const state = path.join(os.homedir(), '.antigravity-bridge');
const { root } = JSON.parse(fs.readFileSync(path.join(state, 'install.json'), 'utf8'));
const { connect } = await import(pathToFileURL(path.join(root, 'lib/client.mjs')).href);

const bridge = await connect();
// Read-only. No model turn or raw account response.
const quota = await bridge.call('quota');
const job = await bridge.call('start', {
  client: 'my-app',
  requestId: 'task-1',
  prompt: 'Summarize README.md',
  workspace: 'D:\\Project',
});
const { jobs } = await bridge.call('wait', { client: 'my-app', jobIds: [job.jobId] });
console.log(jobs[0].result);
```

Methods, parameters, interactive approval/question payloads and job shape are in [docs/protocol.md](docs/protocol.md).

## Test

```bash
npm test
```

Unit tests run against `tests/fake-agy.mjs`; no real model is called.
