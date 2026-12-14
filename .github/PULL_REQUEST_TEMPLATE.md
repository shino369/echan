## What & Why

<!-- Summarize what changed and why it is needed. Link related issues if any (e.g. Closes #123). -->

## How to Verify

<!-- List the commands run or manual steps needed to verify this change (including E2E when applicable). -->

- `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test:coverage`

## Breaking Changes

<!-- Describe any breaking changes and migration steps, or leave as "None." -->

None.

## Checklist

- [ ] PR title follows Conventional Commits (`<type>(<scope>): <description>`)
- [ ] `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test:coverage` passes locally
- [ ] `pnpm test:e2e` passes locally (if Electron, renderer, IPC, or daemon playback changed)
- [ ] No model binaries, personal `src/voice/config.json`, `auth.token`, logs, or credentials are
      committed
