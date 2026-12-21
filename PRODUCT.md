# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Existing static site: plain HTML, CSS and JavaScript, deployed with GitHub Pages from the repository's `site/` directory. No framework or runtime backend.

## Users

Windows 10/11 x64 users who discover DeepSeek Harness Manager and need the current stable installer quickly, with verifiable download details and access to earlier stable versions.

## Product Purpose

DeepSeek Harness Manager is a Windows control center for DeepSeek Harness: environment setup and diagnostics, plugin management, updates with backups and rollback, and credential/permission checks. The public download center exists to turn project discovery into a trustworthy installer download without manual version maintenance.

## Positioning

The download center publishes the exact artifacts produced by the project's release pipeline. Release identity, filenames, sizes, checksums and download links come from GitHub Releases and a generated release manifest rather than hand-edited page copy. It is a distribution surface for the desktop app, not a separate marketplace or binary host.

## Operating Context

Visitors arrive from GitHub, project documentation or the DSH plugin ecosystem on desktop or mobile. The page reads public GitHub Releases, shows only published stable releases, and falls back to the GitHub Releases page when live data is unavailable. Current Windows installers are unsigned and may trigger SmartScreen; the page must say so plainly.

## Capabilities and Constraints

- Latest stable release only in the primary download area; previous stable releases in history.
- Two possible assets: Windows installer (`setup.exe`) and portable (`portable.exe`). Absent assets must not produce download buttons.
- Security details include filename, byte size, version and SHA-256 from the release manifest, with copy support and a link to the source GitHub Release.
- Draft and pre-release entries are excluded. Invalid or mismatched data must not render a version as downloadable.
- Static hosting only; no backend, database, frontend framework, telemetry or secrets in client code.
- GitHub Actions generates the manifest and deploys the site. Authenticode signing, npm wrapper, WinGet, Scoop and mirrors are out of scope for this phase.

## Evidence on Hand

- Repository: `https://github.com/sss-1012/DeepSeek-Harness-Manager`
- Existing icon assets: `assets/icon.png`, `assets/icon.ico`
- Existing installer naming in `package.json` and `.github/workflows/release.yml`
- Existing app visual language in `renderer/style.css`: cool light slate surfaces, deep slate text, cobalt accent, green status, Cascadia/Consolas for technical values, Segoe UI for interface copy.
- No existing download website or GitHub Pages configuration was found before this phase.

## Product Principles

1. Make the latest stable installer the first useful action.
2. Show only what the release data proves exists.
3. Treat integrity data as part of the download, not fine print.
4. Keep release metadata automated from one source of truth.
5. Fail visibly and safely instead of showing an unverified version.
