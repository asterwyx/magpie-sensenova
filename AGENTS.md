# Repository Guidelines

## Project Structure

Extracted from `asterwyx/plugins` (`packages/sensenova`). `index.mjs` implements the SenseNova providers for Magpie and OpenCode. `opencode.mjs` exposes the OpenCode 1.x plugin; `opencode2.mjs` is the vendored OpenCode 2.x adapter.

The `lib/` modules separate sign-in and protocol handling, API key management, Windows credential storage, model discovery, and quota parsing. Tests live alongside `index.mjs` as `*.test.mjs`; `fake.mjs` provides the local test server, and `testdata/` holds sanitized JSON response fixtures.

## Build, Test, and Development

There is no package build step; the hosts load the `.mjs` modules directly. Run these commands from this repository root:

- `bun test` runs the package suite.
- `bun test ./usage.test.mjs` runs the focused quota tests.

## Coding Style

Use JavaScript ES modules with explicit `.mjs` extensions in local imports, two-space indentation, and descriptive camelCase names. Match the surrounding file’s semicolon style: `index.mjs` and the implementation modules use semicolons, while most tests omit them. Keep the provider ID `sensenova-token-plan` stable so existing accounts continue to work.

## Testing

Use `bun:test` and name tests for observable behavior. Import `nonet.mjs` first to block non-local `fetch` and HTTP/2 requests. Reuse the local fake and sanitized fixtures; cover changed behavior with regression tests without using real credentials or contacting SenseNova.

## Commits and Pull Requests

Follow package history with a short, behavior-focused subject such as `sensenova: a key-only account lists what its key serves`. In the PR, explain what changes for users, link the relevant issue if available, and list the checks run. Update `README.md` when sign-in, quota, or model behavior changes.
