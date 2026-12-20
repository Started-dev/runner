# Started Runner

**v0.5.0 preview** — local Docker command executor for Started. No inference, account, gateway or hosted service is required.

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

## Enforced isolation, hard limits and signed usage receipts (v0.5)

Every container (command and dependency install) is built by one function, `isolationArgs` in `src/isolation.js`, and the option list is audited fail-closed before `docker create` (no `--privileged`, `--cap-add`, devices, `-v`/volumes, host PID/user namespaces, published ports; only the expected bind mounts).

- **Profile `started-docker-hardened/1`:** `--network none` (the reviewed install phase alone uses `bridge`), `--read-only` root, `/tmp` tmpfs `noexec,nosuid,nodev` and size-capped (`/work` stays executable), `--cap-drop ALL`, `--security-opt no-new-privileges:true`, non-root `--user 65532:65532`, `--init`, `--ipc private`, `--pids-limit`, `--cpus`, `--memory` with `--memory-swap` equal to it (no swap), `--ulimit nofile`, `--ulimit nproc` (sandbox uid only: `RLIMIT_NPROC` counts every process of that uid on the host, so `pids-limit` is the per-container bound), `--pull never`, `--log-driver none`. The only host mounts are the disposable staged copy (read-only) and, when approved, the read-only dependency cache. Containers carry `dev.started.runner.{scope,phase,instance,created,profile}` labels.
- **Resource policy:** `cpus, memoryBytes, pids, nofile, nproc, tmpBytes, workBytes, timeoutMs, outputBytes, killGraceMs`. Defaults: 1 CPU, 512 MiB, 64 PIDs, 1024 files, 512 tasks, 64 MiB `/tmp`, 128 MiB `/work`, 30 s, 1 MiB output, 2 s grace. Operators lower the compiled hard maximums with `createDockerRunner({resources:{defaults, maximums}})` (or `RUNNER_LIMITS_FILE`, a JSON file holding the same object). Per-command `limits` (`runFiles`/`execute`, or `limits` on `POST /v1/sessions`) reject unknown keys and invalid values; values above a maximum are clamped and listed in `clampedLimits`. `--cpus` is capped at the host CPU count.
- **Hard enforcement:** the runner owns the wall-clock deadline: `docker kill --signal SIGTERM`, then after `killGraceMs` `docker kill --signal SIGKILL`, then `docker rm --force`. Crossing `outputBytes` (stdout+stderr; stderr in artifact-export mode) runs the same escalation and reports `outputLimited:true`. Cancellation runs it too. Every exit path, including errors, removes the container; a failed removal is an error. `runner.reap({olderThanMs})` removes this scope's labeled containers older than `RUNNER_ORPHAN_AGE_MS` (default 1 h) that this process is not running; the HTTP service runs it at startup. Containers made by v0.4 carry no scope label and are not reaped.
- **Measurement:** each result has `usage` and the `limits` applied. Every field is `{measured, value, source, bound}` or `{measured:false, value:null, reason}`. Exit code, `OOMKilled` and wall time come from `docker inspect` State after exit (`docker-state`, exact to the millisecond; without timestamps the runner's monotonic clock is used and marked `bound:'upper'`). CPU time and peak memory come from Engine API stats samples (`/containers/<id>/stats?one-shot=true`, every 200 ms) taken while the container runs, so they are **lower bounds** (work after the last sample is missed, and a command shorter than the first sample reports `measured:false`). Peak memory is the cgroup v1 `max_usage` high-water mark or, on cgroup v2, the largest sampled usage; both include page cache. Output bytes are counted on the attach stream. Nothing is estimated or defaulted.
- **Signed receipts:** with `RUNNER_RECEIPT_KEY_FILE` (a private 0600 file holding at least 32 random bytes as hex or base64url, e.g. `openssl rand -hex 32`; `RUNNER_RECEIPT_KEY` is accepted but files are preferred) and optional `RUNNER_RECEIPT_KEY_ID`, each command result includes `receipt`. Format `started.runner.usage-receipt` v1: `{format, version, alg:'HMAC-SHA256', keyId, payload, mac}`, where `mac` is base64url HMAC-SHA256 over `"started.runner.usage-receipt/v1\n"` followed by the canonical JSON (sorted keys, no whitespace, finite numbers only) of everything except `mac`. The payload holds runner version/instance/scope/profile, `binding {session, commandIndex, sequence, subject}`, a 128-bit `nonce`, `issuedAt`, the argv SHA-256, exit/timeout/output-limit outcome, applied and clamped limits, `usage`, install-phase usage and container timestamps. `verifyUsageReceipt(receipt, {keys|key, expect, maxAgeMs})` is exported; consumers must reject repeated nonces themselves. `test/fixtures/receipt-v1.json` is a fixed test vector. The key is never logged or serialized.

**Trust model.** HMAC shows a receipt came unaltered from a holder of the key. It does not show that the host, Docker daemon or runner process is honest: whoever holds the key (including a worker that embeds the runner library) can sign anything. For a meaningful boundary, run the runner as its own service and OS user, keep the key readable only by it, and give the consumer the verification key separately.

**What this is not.** Docker isolation is container-level: workloads share the host kernel, and a kernel or runtime escape defeats it. The default seccomp and AppArmor/SELinux profiles stay in effect but are not tightened further here. For untrusted or multi-tenant production work, use a VM-backed or user-space kernel runtime (gVisor, Kata Containers, Firecracker) and dedicated hosts. Disk I/O bandwidth, network egress during the install phase, and image contents are not metered or limited.

## Optional local API

```sh
export RUNNER_SHARED_SECRET="$(openssl rand -hex 32)"
npm start
```

Binds to 127.0.0.1:8787 by default; bearer secret required except for liveness (/health). Health reports service liveness only, not verified Docker readiness. POST /v1/sessions accepts `{kit:{tools:{deny:["wallet.sign"]}},confirm:true,command:{program:"node",args:["--version"]},files:{}}`. GET /v1/sessions/:id reports actual structured result or failure; DELETE requests cancellation. Legacy string-only commands deliberately fail. Sessions/output are in memory, bounded, not encrypted; this is a single-operator local interface.

v0.5 additions (all optional and backwards compatible): `GET /v1/limits` returns defaults, maximums and hard maximums. `GET /fingerprint` adds `limits`, `isolation`, `supervised` and `receipts:{alg,keyId}|false`. `POST /v1/sessions` accepts `limits` (400 when invalid; the 202 reply lists applied and clamped limits) and `receipt:{subject}`, a caller binding of up to 200 characters `[A-Za-z0-9:._/-]`. The receipt binds `session` to the session id and `commandIndex` to 0. The session view includes `result.usage`, `result.limits` and `result.receipt`, and `GET /v1/sessions/:id/receipt` returns the receipt alone. Other env vars: `RUNNER_SCOPE` (label scope for tracking and reaping) and `RUNNER_ORPHAN_AGE_MS`.

With `RUNNER_DEPENDENCY_CACHE` (and optional `RUNNER_CA_FILE`), `POST /v1/plans {files}` returns the dependency plan, and a session request must echo it as `dependencies` to permit the install. With `RUNNER_ARTIFACT_DIR`, a session request may include `artifacts`. The session view lists exported files without host paths, and `GET /v1/sessions/:id/artifacts/<url-encoded path>` returns a listed file after re-checking its hash.

## Validation

`npm test` checks snapshot rules, argument construction, mocked Docker lifecycle/exit evidence, timeout and failure behavior, dependency detection and approval enforcement, the artifact stream parser, and authenticated HTTP handling. `npm test` also covers the isolation builder and audit, policy clamping and rejection, deadline escalation, output cap, cleanup and the reaper. These use a fake Docker CLI (a Node script run by absolute path that records each call), plus receipt canonicalization, signing, tamper detection and the HTTP receipt endpoint. `npm run test:docker` performs real container checks: isolation, a reviewed lockfile install from the npm registry followed by an offline command, cache reuse, sealing and change refusal, and artifact export with hashes and skipped links. It also checks, from inside a real container, the capability set, no-new-privileges, ulimits, cgroup memory and PID limits, read-only root and noexec `/tmp`; an OOM kill reported by Docker; measured CPU and memory with a verified receipt; SIGTERM-ignoring processes killed at the deadline; the output cap; and the reaper. It needs registry access, plus `RUNNER_TEST_CA_FILE` behind a TLS-inspecting proxy. Runner CI pulls the trusted image and runs it. A successful unit suite alone is not proof of isolation. The pip check runs when `python:3.12-slim` (or `RUNNER_TEST_PYTHON_IMAGE`) is loaded and is skipped otherwise.

### v0.4 review hardening

Dependency installation uses the bounded dependency-file limits rather than the smaller source snapshot limit. The reviewed lockfile and captured manifest stay paired, and an explicitly reviewed empty plan cannot silently become a dependency mount. Keep the dependency cache and artifact directory outside project workspaces. Exported files are checked against strict ustar termination, portable paths and the recorded size/content hash; links and special entries are never served. The cache remains an operator-trusted local store, not a security boundary against another process running as the same OS user. Cache identity currently includes the configured image reference: use a trusted immutable digest for reproducible builds. The approved network install phase is not a network egress filter.
