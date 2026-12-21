# AGENTS.md — notes for AI coding agents

This file is for automated agents (and humans) working **in this repository**. Read it before editing.

## What this project is

A Windows desktop control center (Electron) for **DeepSeek Harness** (`@deepseek-ai/dsh`): launch/stop
profiles, manage plugins, diagnose the environment, update/roll back the global CLI, audit credentials.
It also ships a small DSH entry plugin under `plugin/`.

## Layout

| Path | What lives there |
|---|---|
| `main.js` | Electron main process: window, tray, IPC handlers, startup self-registration |
| `preload.js` | `contextBridge` surface — every renderer capability is allow-listed here |
| `renderer/` | Plain HTML/CSS/JS UI (no build step). **UI text is Chinese** |
| `src/` | Core modules: `dsh.js` (CLI wrapper), `tool.js` (npm/pnpm runner), `status.js` (process supervision), `desktop.js` (official desktop app detection), `proc.js` (process enumeration for the update pre-flight), `plugins/` (+ `sources/`), `compat.js`, `update.js`, `diagnose.js`, `security.js`, `env.js`, `store.js`, `paths.js` |
| `plugin/` | DSH entry plugin: host `lib/index.js` (routes + `tapIndex`), official client-plugin entry `lib/client.js` (`window.__ModuleLoader__.load`), HTTP-injection fallback `lib/panel.js`, plus its tests. **`client.js` and `panel.js` are independent copies — change both together** |
| `scripts/` | `smoke.js`, `check-docs.js`, `prepack.js`, `archive-build.js`, `sync-releases.js`, `verify-signature.ps1`, icon generators |
| `docs/` | Development & troubleshooting docs (English + `docs/zh-CN/`) |

## Commands

```powershell
npm install
npm start                        # run the app
node scripts/smoke.js            # core-module smoke test (no GUI needed)
node scripts/check-docs.js       # verify relative + external links (--offline to skip externals)
node plugin/test/host.test.js    # plugin host-side self-check (mock ctx)
node plugin/test/boot-check.mjs  # plugin end-to-end: isolated profile + real dsh boot on port 3099
node scripts/compat-repair-test.js  # one-click repair regression: retired bundle removed, healthy profile-only left alone (isolated DSH_HOME)
npm run pack                     # build installer + portable into dist/ (also archives locally)
npm run verify-signature         # check the Authenticode signature + SHA-256 of every dist/ artifact
npm run verify-signature:strict  # same, but exit 1 if anything is unsigned
```

Before claiming a change works, run at least `smoke.js`, `check-docs.js --offline` and — if you touched
`plugin/` — `plugin/test/host.test.js`.

## Hard rules

1. **Never disturb a running DSH or the user's real profiles.** The user's live session may be served by
   `dsh web` on `127.0.0.1:3080`. Do not stop it, do not rewrite `~/.dsh/profiles/web/**`, and never delete
   files under `~/.dsh` or `~/.dsh-manager`. End-to-end tests must use an isolated `DSH_HOME` and a
   non-default port (see `plugin/test/boot-check.mjs` for the pattern).
2. **Never print secrets.** `~/.dsh/.credentials.yaml` holds provider keys in plaintext and the manager
   stores its own secrets DPAPI-encrypted. Do not echo, log or copy their values anywhere — not into
   commit messages, issues, docs or chat. When a test needs a key, use a mock (`scripts/smoke.js` does).
3. **Chat with the maintainer before adding application features.** For this project the maintainer wants
   implementation details and expected behaviour agreed first; docs, tests and fixes can proceed directly.
4. **Do not silently change product behaviour.** Enable/disable state belongs to the manager
   (`~/.dsh-manager/plugins/<profile>/overrides/state.yml`, injected via `dsh --patch`); never write to a
   profile's own `cordis.patch.yml` or modify installed plugin packages.
5. **Launch dsh with the real `node.exe`.** Using Electron's bundled Node (`ELECTRON_RUN_AS_NODE`) aborts
   the profile boot with `hmr: --expose-internals is required`. `src/dsh.js` already handles this.
6. **Keep the READMEs factual.** No invented features, screenshots or links. `README.md` is English,
   `README.zh-CN.md` is Chinese and both must stay in sync; the same applies to `docs/` vs `docs/zh-CN/`.
7. **Dependencies are a last resort.** `renderer/` has no build step by design; the packaged app must not
   depend on Node built-ins Electron lacks (e.g. `undici`) — use `node:https`.
   **PowerShell scripts with non-ASCII text must keep a UTF-8 BOM** (`scripts/verify-signature.ps1` does).
   Windows PowerShell 5.1 reads BOM-less files as ANSI, which turns Chinese comments into mojibake and can
   break parsing; editing tools may strip the BOM, so check the first three bytes (`EF BB BF`) after editing.
8. **`profiles/desktop` belongs to the official desktop app.** Upstream states the CLI must not start or
   modify that profile. `src/profiles.js` marks it `external`/`readOnly`; keep that guard on every new
   code path (start/stop, plugin changes, compatibility repair, backup/restore). The same applies to
   backups: never restore an external profile.
9. **Update/rollback must refuse while anything uses the global dsh.** npm replacing locked files is what
   produced the historical `EBUSY` + half-updated install. Keep the `runningWorkloads()` pre-flight in
   front of `doUpdate`/`rollback`/`reinstallDsh`, and never kill the user's desktop app for them.

## Release flow

1. Bump `version` in `package.json`, add a section to `RELEASE_NOTES.md` (and `CHANGELOG.md`).
2. Rebuild: `npm run pack` (this writes `dist/` **and** copies the installers into the local archive
   `<archiveRoot>/v<version>/`, default `E:\Work\DSH-Manager-Releases` — the maintainer wants a local copy
   of every published build). Signature verification is a **separate** step (`npm run verify-signature`,
   strict variant `verify-signature:strict`): it stays out of `pack` so a verification hiccup can never
   block a release, and an unresolvable `WIN_CSC_LINK` is treated as "not configured" (electron-builder
   itself refuses to build with a bogus link: `Env WIN_CSC_LINK is not correct, cannot resolve`).
   See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
   **Note:** `electron-builder --win nsis` fails while the app is running (NSIS aborts when a process with
   the same executable name exists), and closing the manager must not kill the user's harness — build the
   portable locally and let CI (or a machine where the app is closed) produce the setup, then
   `npm run sync-releases --only v<version>`.
3. Push a `v*` tag; `.github/workflows/release.yml` builds on `windows-latest` and publishes the GitHub
   Release (both installers plus `SHA256SUMS.txt` and `release-manifest.json`). CI must pass first (`.github/workflows/ci.yml`).
4. Optional: `npm run sync-releases` mirrors every published release back into the same archive.

Steps 3–4 are automated: **`npm run release`** (`scripts/release.js`) runs pre-flight (version / notes / tag /
`app.asar` sanity / no `require(` in `renderer/`), the test suites, commit, tag, push, waits for the CI run,
then **verifies the published package** (`npm run verify-artifact --release v<version>`, which downloads the
Release portable and inspects its `app.asar`), syncs the artifacts into the local archive and finally
publishes `plugin/` to npm. `--dry-run` only checks, `--from=<step>` resumes after a failure, `--no-npm` /
`--no-wait` / `--skip-tests` skip a stage. The npm stage delegates to `scripts/publish-plugin.js`, which
waits for a login instead of failing when the credentials are missing (see below).

**Checksums:** the same source produces *different* binaries locally and on CI, so quote only the digests
from the GitHub Release (the script prints those first and labels the local ones as local-only).

The npm plugin has its own semi-automatic entry point: **`npm run publish:plugin`**
(`scripts/publish-plugin.js`). It checks the version against the desktop app, prints the exact tarball
contents (`npm pack --dry-run`), runs the plugin tests and refuses to re-publish an existing version.

Authentication and 2FA are treated as "wait for the human", not as failures:

- **Not logged in** → prints the login URL (`https://www.npmjs.com/login`), then runs
  `npm login --auth-type=web` in the same terminal (npm opens the browser / prints its own session URL and
  blocks) and polls `npm whoami`; it continues automatically as soon as a login is detected — including a
  login done in another terminal. `--no-login` skips the prompt, `--wait=<seconds>` tunes the polling window
  (default 300). Only if nothing happens does it exit with code 2.
- **Publish needs 2FA (EOTP)** → retries through npm's own browser challenge (`npm publish
  --auth-type=web`), falling back to asking for the 6-digit code (`--otp=` to pass it up front).

`--dry-run` needs no credentials. `npm run release` delegates its final `npm` step to this script so the
logic lives in one place only. The repository root `package.json` is `private: true` on purpose: publishing
from there would ship `.github/`, `docs/` and `AGENTS.md` under the unrelated name `deepseek-harness-manager`.

## Definition of done

- Behaviour verified by actually running it (not by reading code), with the evidence stated plainly.
- Tests/docs updated when they describe what changed.
- No leftover state: test profiles, temp dirs, background jobs and junctions cleaned up.
