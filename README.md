# Started Runner

**v0.4.0 preview** — local Docker command executor for Started. No inference, account, gateway or hosted service is required.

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
- Bounded output (last 24,000 characters). One active command per runner instance. No persistent shell or shared runner storage. Without the options below there are no package downloads or exported files.

Docker daemon access is privileged; use on a dedicated trusted development machine, never expose the service publicly or mount a Docker socket in the workload. Docker containers share the host kernel and are not a hardened multi-tenant security boundary. Rootless Docker/alternate sockets, Docker Desktop, VM runtimes and live platform tests remain future work.

## Dependency-aware builds (v0.4)

`createDockerRunner({dependencies:{cacheDir:'/abs/cache', caFile?, registry?, installTimeoutMs?, memory?, installBytes?}})` adds a separate install phase in front of the offline command:

- **Supported inputs:** npm with a committed `package-lock.json`/`npm-shrinkwrap.json` (lockfileVersion 2–3, https registry tarballs with integrity hashes; no workspaces or linked packages), or pip with a `requirements.txt` where every requirement is `name==version` with `--hash=sha256:…`. Anything else is reported as `install:'unsupported'` with a reason, and the command runs without dependencies.
- **Review first:** `runner.plan({cwd})` (also `runner.execute.plan`) returns `{ecosystem, lockfile, lockHash, key, packages, install:'cached'|'network'}`. A cache miss installs only when the caller passes that plan back as `execute({..., plan})`; without it the call is refused. If the manifest or lockfile changed since review (different key), or a cached plan's cache disappeared, the call is refused.
- **Install container:** network on (Docker bridge; hosts cannot be restricted by Docker itself), but **no source code**: only the manifest and lockfile are mounted read-only. Lifecycle scripts are disabled (`npm ci --ignore-scripts`; `pip --require-hashes --only-binary=:all:`, so no `setup.py` runs). Read-only root, dropped capabilities, no-new-privileges, nonroot (the runner's own UID when not root), PID/memory/CPU limits; output is built on a bounded tmpfs (default 1 GiB) before it is copied to the cache. `caFile` mounts a CA bundle for TLS-inspecting proxies; `registry` sets an https mirror.
- **Cache:** keyed by SHA-256 of format, ecosystem, image, lockfile and dependency fields of the manifest. Entries are committed atomically and sealed read-only on the host. The offline command mounts the entry read-only at `/deps` (`node_modules` is linked into the working copy; pip uses `PYTHONPATH=/deps/python`). Network stays off for the command. Cache entries are trusted on reuse; delete the directory to force a reinstall.

Integrity comes from the lockfile hashes that npm and pip verify; the runner does not audit package contents. Native addons that need lifecycle scripts will not build in this mode.

## Authorized artifact export (v0.4)

`createDockerRunner({artifactDir:'/abs/artifacts'})` lets an approved command list up to 16 relative paths (`execute({..., artifacts:['dist','coverage/lcov.info']})`). After the command exits (any exit code), the container streams exactly those paths as a ustar archive on stdout, while command output is redirected to stderr. The host parser accepts only regular files and directories under the approved paths. It rejects traversal, protected names (`.env`, `.git`, keys), bad checksums and anything over 512 files, 16 MiB per file or 32 MiB in total. It skips symlinks, hardlinks and devices, and lists them in the result. Files are written with `wx` into a fresh `artifactDir/<id>/files` (mode 0600). `artifactDir` must resolve outside the workspace. A `manifest.json` records SHA-256s, missing paths, skipped entries and the command. Nothing is copied back into the workspace. Export failure is reported as `artifacts:{error}` beside the real exit code. `runner.execute.capabilities` reports `{artifacts, dependencies}`.

## Optional local API

```sh
export RUNNER_SHARED_SECRET="$(openssl rand -hex 32)"
npm start
```

Binds to 127.0.0.1:8787 by default; bearer secret required except for liveness (/health). Health reports service liveness only, not verified Docker readiness. POST /v1/sessions accepts `{kit:{tools:{deny:["wallet.sign"]}},confirm:true,command:{program:"node",args:["--version"]},files:{}}`. GET /v1/sessions/:id reports actual structured result or failure; DELETE requests cancellation. Legacy string-only commands deliberately fail. Sessions/output are in memory, bounded, not encrypted; this is a single-operator local interface.

With `RUNNER_DEPENDENCY_CACHE` (and optional `RUNNER_CA_FILE`), `POST /v1/plans {files}` returns the dependency plan, and a session request must echo it as `dependencies` to permit the install. With `RUNNER_ARTIFACT_DIR`, a session request may include `artifacts`. The session view lists exported files without host paths, and `GET /v1/sessions/:id/artifacts/<url-encoded path>` returns a listed file after re-checking its hash.

## Validation

`npm test` checks snapshot rules, argument construction, mocked Docker lifecycle/exit evidence, timeout and failure behavior, dependency detection and approval enforcement, the artifact stream parser, and authenticated HTTP handling. `npm run test:docker` performs real container checks: isolation, a reviewed lockfile install from the npm registry followed by an offline command, cache reuse, sealing and change refusal, and artifact export with hashes and skipped links. It needs registry access, plus `RUNNER_TEST_CA_FILE` behind a TLS-inspecting proxy. Runner CI pulls the trusted image and runs it. A successful unit suite alone is not proof of isolation. The pip check runs when `python:3.12-slim` (or `RUNNER_TEST_PYTHON_IMAGE`) is loaded and is skipped otherwise.

### v0.4 review hardening

Dependency installation uses the bounded dependency-file limits rather than the smaller source snapshot limit. The reviewed lockfile and captured manifest stay paired, and an explicitly reviewed empty plan cannot silently become a dependency mount. Keep the dependency cache and artifact directory outside project workspaces. Exported files are checked against strict ustar termination, portable paths and the recorded size/content hash; links and special entries are never served. The cache remains an operator-trusted local store, not a security boundary against another process running as the same OS user. Cache identity currently includes the configured image reference: use a trusted immutable digest for reproducible builds. The approved network install phase is not a network egress filter.
