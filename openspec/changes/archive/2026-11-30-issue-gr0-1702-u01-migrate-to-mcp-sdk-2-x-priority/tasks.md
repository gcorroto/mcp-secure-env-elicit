# Tasks

## 1. Dependencies and clients

- [x] 1.1 Replace the SDK dependency with server and client packages at 2.4.0 or later, retain Zod 4, update the lockfile and SDK-related verification scripts, and verify dependency installation succeeds.
- [x] 1.2 Migrate child client types and stdio, SSE and streamable HTTP transports; adapt fixtures to 2.x and create one MCP server per HTTP connection, then run the child and remote-server tests.
- [x] 1.3 Check Zod record schemas for explicit key and value schemas and verify configuration schema tests pass.

## 2. Server and lifecycle

- [x] 2.1 Migrate the wrapper server and dynamic child-tool forwarding to 2.x, preserving tool list names, descriptions, field types, required flags, defaults and descriptions; verify management and child-tool contract comparisons and invalid-argument `isError` results.
- [x] 2.2 Replace stdio startup with `serveStdio(() => buildServer())` without awaiting its handle; preserve initialization, elicitation, stderr warnings, exit codes and bounded shutdown, and run lifecycle and shutdown tests.
- [x] 2.3 Update smoke tests to invoke TypeScript through `process.execPath` and `node_modules/typescript/bin/tsc` when compilation is needed; verify they run without invoking npm through `execFileSync`.

## 3. Integrated verification

- [x] 3.1 Compare representative original and migrated tool lists, results, stderr and exit behavior, allowing the specified invalid-argument difference; verify startup warnings and child cleanup remain intact.
- [x] 3.2 Install dependencies using the repository's package manager and run `npm run check`, resolving failures without weakening or removing existing tests.
