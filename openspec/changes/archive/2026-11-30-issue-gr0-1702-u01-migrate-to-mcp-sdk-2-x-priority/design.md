# Design

## Context

The wrapper uses the low-level SDK server to forward child JSON schemas verbatim, and SDK clients for stdio, streamable HTTP and SSE children. The Express HTTPS listener serves sign-in and path settings, not MCP transport. Startup also coordinates elicitation, autostart, stderr diagnostics and bounded shutdown. Zod is already `^4.4.3`.

## Goals / Non-Goals

**Goals:** Preserve externally observable behavior and dynamic schemas while migrating both server and client integrations and their fixtures.

**Non-Goals:** Redesigning the sign-in UI, configuration, commands, or child protocol contracts.

## Decisions

- Use `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0 or later, retaining Zod 4 and updating lockfile and SDK-related verification. Adapt all imports, types and transports, including fixtures. Retaining the old SDK would leave the migration incomplete.
- Use `serveStdio(() => buildServer())` without awaiting its handle. Adapt its factory and lifecycle wiring to preserve the shared child manager, elicitation bridge, initialization, diagnostics and cleanup. Verify connection failure and EOF paths; do not assume the old transport hooks still apply.
- Preserve child JSON schemas and dynamic list notifications using supported 2.x APIs. A blanket conversion to static Zod registrations risks changing forwarded schemas; choose the supported proxy mechanism after checking the installed SDK API. Preserve the existing tool list field-by-field.
- Use a fresh MCP server per HTTP connection in Express-based MCP test fixtures. The application's Express sign-in listener remains distinct from MCP HTTP transport. Preserve SSE and streamable HTTP coverage.
- Exercise invalid arguments as SDK 2.x error results. Compare the remaining contract, stdout, stderr and exit behavior with the original, allowing only the explicitly specified difference. Smoke-test compilation through `process.execPath` and the TypeScript CLI, never `execFileSync('npm', ...)`.

## Risks / Trade-offs

- Dynamic tool schemas or SDK serialization can drift → compare tool lists and forwarded schemas across representative children.
- Startup and shutdown integration can lose warnings or leak processes → test stderr, EOF, signals, failures and child cleanup.
- Transport and elicitation API changes can alter behavior → run existing integration tests and targeted parity checks across transports.

## Migration Plan

Update dependencies and integrations together, retain existing tests, add targeted parity checks, and run the repository checks. Roll back the change as a unit if compatibility fails; no persisted data migration is planned.
