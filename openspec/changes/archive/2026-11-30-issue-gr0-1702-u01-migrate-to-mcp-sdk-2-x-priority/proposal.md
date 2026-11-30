# Proposal

## Why

The wrapper and its child clients depend on MCP SDK 1.x. Migrating to the 2.x packages keeps the integration current while preserving the wrapper's observable contract.

## What Changes

- Replace the 1.x SDK with server and client packages at 2.4.0 or later, retaining Zod 4 and adapting startup, transports, fixtures and verification scripts.
- Preserve management and dynamically proxied tool listings, results, startup diagnostics, commands and lifecycle behavior. Invalid tool arguments follow the SDK 2.x `isError: true` result behavior.
- Verify stdio and remote child connections, elicitation, shutdown and contract parity without weakening existing tests.

## Capabilities

### New Capabilities

- `mcp-wrapper`: MCP management and child-tool proxy contract, including SDK 2.x invalid-argument results.

### Modified Capabilities

None.

## Impact

Package dependencies and lockfile, MCP server and child client adapters, stdio lifecycle, test fixtures and verification scripts are affected. The HTTPS Express app serves the sign-in UI; remote MCP HTTP servers occur in test fixtures and must use a server per connection.
