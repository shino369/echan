# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch and latest `0.x` state.

| Version        | Supported |
| -------------- | --------- |
| `0.x` (latest) | Yes       |
| `main`         | Yes       |
| Older versions | No        |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull
requests.**

Instead, use
[GitHub Private Vulnerability Reporting](https://github.com/shino369/echan/security/advisories/new)
to submit a confidential report directly to the maintainer.

When submitting a report, please include as much of the following as you can:

- The affected component (for example: Electron main/preload/renderer, `echan://` protocol handler,
  local Unix socket / Windows named pipe IPC, `auth.token` handling, daemon/hook subprocess
  invocation, `cli/assets.js` archive extraction, or voice tagger / CLI integration)
- The commit SHA or version, OS, and Node.js / pnpm / Electron versions
- Clear reproduction steps or a minimal proof of concept
- The potential impact and any suggested remediation

> Never include real API keys, `auth.token` values, credentials, `src/voice/config.json` secrets,
> `.env` file contents, or private models in your report.

## Response Process

`echan` is maintained on a best-effort basis. You can expect an initial acknowledgment within 7
days. Once a report is confirmed, we will work on a fix and coordinate disclosure before publishing
details.
