# Started Runner

**v0.3.0 preview** — local Docker command executor for Started. No inference, account, gateway or hosted service is required.

The prior runner simulated success; this version replaces that behavior. It runs a command in an operator-selected, already-local trusted Linux image using the local Unix Docker socket. It does not execute the requested command on the host when Docker is unavailable.

## Use locally

On a Linux machine with Node.js 22+ and a local Docker daemon at `/var/run/docker.sock`, pull a trusted image deliberately:

```sh
docker pull node:22-bookworm-slim
npm test
npm run test:docker
```

Runner exports `createDockerRunner({image?, timeoutMs?})`. The configured image is trusted infrastructure, not model-selected; prefer a reviewed digest for reproducible execution. For CLI or App use `STARTED_RUNNER_IMAGE` to choose an already-loaded image. The default is `node:22-bookworm-slim`. The optional Dockerfile builds a **workload image**, not the API server.

```js
import {createDockerRunner} from '@started/runner';
const runner = createDockerRunner();
const result = await runner.execute({cwd: '/authorized/project', program: 'node', args: ['--version']});
```

The caller owns authorization. Agent asks for approval before every command; this low-level library is for trusted orchestrators. It snapshots only bounded UTF-8 regular files (800 files, 4,000 entries, 512 KiB/file, 8 MiB aggregate); symlinks, hardlinks, binary files, generated directories and common secret filenames are excluded. This is **not** complete gitignore or secret detection; choose a narrowly scoped, trusted project. No file modes, dependency directories, artifacts or command-generated edits are copied back.

## Execution contract

- Separate throwaway container; input staged privately, mounted read-only; writable bounded tmpfs for the execution copy and temp files.
- Fixed network-none policy, nonroot user, dropped capabilities, no-new-privileges, read-only root filesystem, CPU, memory and PID limits. Docker default seccomp remains in effect. No host Docker socket or host workspace mounted into the workload.
- Explicit argv passed through a fixed bootstrap script, not a model-interpolated command string. Record exit state using Docker inspect. A failed create/start/inspect/cleanup is an execution error, not success.
- Thirty-second default command timeout; forced container removal on success, failure and abort, and temporary source deletion. Setup/cleanup have separate timeouts. Daemon interruption can prevent cleanup; inspect containers labeled `dev.started.runner=preview` after a failure.
- Bounded output (last 24,000 characters). One active command per runner instance. No persistent shell, shared runner storage, package downloads or artifact export. Dependency-based builds need a suitable preloaded trusted image (the default image is a Node base, not a project dependency image).

Docker daemon access is privileged; use on a dedicated trusted development machine, never expose the service publicly or mount a Docker socket in the workload. Docker containers share the host kernel and are not a hardened multi-tenant security boundary. Rootless Docker/alternate sockets, Docker Desktop, VM runtimes and live platform tests remain future work.

## Optional local API

```sh
export RUNNER_SHARED_SECRET="$(openssl rand -hex 32)"
npm start
```

Binds to 127.0.0.1:8787 by default; bearer secret required except for liveness (/health). Health reports service liveness only, not verified Docker readiness. POST /v1/sessions accepts `{kit:{tools:{deny:["wallet.sign"]}},confirm:true,command:{program:"node",args:["--version"]},files:{}}`. GET /v1/sessions/:id reports actual structured result or failure; DELETE requests cancellation. Legacy string-only commands deliberately fail. Sessions/output are in memory, bounded, not encrypted; this is a single-operator local interface.

## Validation

`npm test` checks snapshot rules, argument construction, mocked Docker lifecycle/exit evidence, timeout and failure behavior, and authenticated HTTP handling. `npm run test:docker` performs real container checks; Runner CI pulls the trusted image and runs it. A successful unit suite alone is not proof of isolation.
