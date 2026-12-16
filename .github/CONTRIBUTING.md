# Contributing to echan

Thanks for your interest in contributing to **echan**!

This repository provides a local Live2D desktop avatar (Electron) and Japanese TTS voice daemon
(Node.js ESM + `speech.cpp`) for coding agents (`Claude Code`, `Codex`, `agy`, `dsh`, and
`kyoten`). See [docs/design.md](../docs/design.md), [docs/avatar.md](../docs/avatar.md), and
[docs/voice.md](../docs/voice.md) for architecture and protocol details.

## Prerequisites

- **Node.js 24+** (`engines.node >=24`)
- **pnpm 12.14.0+**, managed via Corepack (`corepack enable`) — do not use `npm`
- Optional for end-to-end tests: an imported model via `node cli/echan.js fetch` (or
  `ECHAN_E2E_MODEL=<path>`)
- Optional for live voice synthesis: [speech.cpp](../docs/voice.md) and `ffplay` (ffmpeg)

## Local Setup

```bash
git clone https://github.com/shino369/echan.git
cd echan
corepack enable
pnpm install --frozen-lockfile
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test:coverage
```

To run the full quality gate including Electron/Playwright end-to-end tests:

```bash
node cli/echan.js fetch
pnpm check
```

## Making Changes

1. **Branch from `main`** using `<type>/<brief-description>` (for example,
   `fix/windows-pipe-token` or `feat/new-cue`). Never commit directly on `main`.
2. **Write tests alongside code changes.** The Vitest suite (`pnpm test:coverage`) enforces at least
   **95% coverage** (statements, branches, functions, and lines) on both Linux and Windows CI.
3. **Keep dependencies minimal and safe.** `pnpm-workspace.yaml` enforces a 7-day
   `minimumReleaseAge` and restricts build scripts (`onlyBuiltDependencies: [electron]`). Never
   bypass `minimumReleaseAge`.
4. **Keep local IPC private.** Control endpoints must remain local-only (per-user Unix socket
   `0600` or Windows named pipe with per-user `auth.token`); never bind a TCP port for control.
5. **Keep docs in sync.** Document protocol or engine changes under `docs/`. Leave the top-level
   trilingual READMEs (`README.md`, `README.ja.md`, `README.zh-TW.md`) untouched unless updating all
   three together.
6. **Never commit models, personal voice configs, logs, or secrets.** `src/voice/config.json`,
   exported model files (`*.p2lrt`, `*.moc3`), `auth.token`, `.env*`, `*.key`, and `*.pem` must
   stay untracked. The one vendored exception is the bundled MIT PSD2Live web runtime under
   `src/tools/cubism/runtime/` (`p2l.js`, `p2l_runtime.wasm`; provenance and license in
   `LICENSE.txt`), so other `*.wasm` files stay untracked.

## Quality Gate

Before opening a pull request, run:

```bash
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test:coverage
```

If your change touches Electron, the renderer, IPC, or daemon playback, also run:

```bash
pnpm test:e2e
```

## Commit & Pull Request Conventions

- **Conventional Commits**:
  - Format: `<type>(<scope>): <description>` (for example, `fix(daemon): preserve audio on refusal`
    or `docs(readme): add localized guides`)
  - Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `style`, `perf`, `ci`, `build`
  - Description: imperative mood, lowercase, ≤50 characters, no trailing period
- Do not add attribution lines (`Co-Authored-By`, `Generated with …`) to commits or PRs.
- Use a Conventional Commit title for your PR and fill out the pull request template (what/why, how
  to verify, breaking changes).

## Security

To report a security issue, please follow [.github/SECURITY.md](./SECURITY.md) instead of opening a
public issue.
