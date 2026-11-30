# mcp-wrapper Specification

## Purpose

Expose configured child MCP servers through a wrapper that manages their lifecycle and forwards their tools.

## Requirements

### Requirement: Tool discovery preserves the wrapper contract
The wrapper SHALL expose the existing management tools and running child tools with the same names, descriptions, and input field types, required flags, defaults and descriptions as before migration.

#### Scenario: Child tools change
- **WHEN** a configured child starts or stops
- **THEN** tool discovery reflects its namespaced tools and clients receive the existing list-changed notification behavior.

### Requirement: Tool calls retain their behavior
The wrapper SHALL preserve management and proxied tool results, errors, cancellation and progress behavior, except for the specified invalid-argument behavior.

#### Scenario: Invalid tool arguments
- **WHEN** a tool receives invalid arguments
- **THEN** the tool returns an error result with `isError: true` rather than a protocol error.

### Requirement: Startup and shutdown remain compatible
The wrapper SHALL preserve commands, exports, startup stderr warnings and lifecycle behavior, including child cleanup on disconnect or shutdown.

#### Scenario: Startup diagnostics
- **WHEN** startup encounters a condition that previously emitted a warning
- **THEN** the same warning remains on stderr.

### Requirement: Child transports remain usable
The wrapper SHALL continue to connect to configured stdio and remote MCP children and proxy their tools and elicitation behavior.

#### Scenario: Remote child connection
- **WHEN** a configured remote child is started
- **THEN** its tools can be discovered and invoked through the wrapper.
