import {
  Client,
  INVALID_REQUEST,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  // Legacy SSE is still used by deployed child servers.
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type FetchLike,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/client/stdio';
import { Agent, fetch as undiciFetch } from 'undici';

import {
  type RemoteServerConfig,
  type StdioServerConfig,
  type WrapperConfig,
} from '../schemas/wrapper-config.js';
import { type PathSettings } from './path-settings.js';
import { resolveInputType } from './input-type.js';
import { DEFAULT_TOOL_TIMEOUT_MS, toolCallRequestOptions, type ToolCallOptions } from './tool-call-options.js';
import {
  collectSecretReferences,
  resolveRemoteTemplates,
  resolveStdioTemplates,
} from './placeholders.js';
import { killProcessTree } from './process-tree.js';
import {
  type SecretField,
  type SecretRequestService,
  type SecretResolution,
} from './secret-request-service.js';
import { type SecretVault } from './secret-vault.js';

/** Joins a server name and a tool name into the namespaced tool the wrapper
 * exposes. Server names cannot contain underscores, so the split-back on the
 * first `__` is unambiguous. */
export const TOOL_SEPARATOR = '__';

export type ChildState = 'stopped' | 'starting' | 'running' | 'error';

export interface ChildStatus {
  name: string;
  state: ChildState;
  transport: 'stdio' | 'http' | 'https' | 'sse';
  autoStart: boolean;
  /** Names (never values) of secrets still missing from the vault. */
  missingSecrets: string[];
  /** Live sign-in URL when a prompt is pending for this server. */
  signInUrl?: string;
  toolCount?: number;
  lastError?: string;
}

export interface ChildToolInfo {
  serverName: string;
  /** The namespaced name exposed to the wrapper's client. */
  name: string;
  description?: string;
  inputSchema: unknown;
}

export type StartResult =
  | Readonly<{ ok: true; serverName: string; tools: string[]; alreadyRunning: boolean }>
  | Readonly<{ ok: false; code: 'SECRETS_REQUIRED'; url: string; message: string }>;

export interface ChildServerManager {
  /** Configured server names in declaration order. */
  names: () => string[];
  status: () => ChildStatus[];
  /** Start a server, prompting for missing secrets first. */
  ensureStarted: (name: string) => Promise<StartResult>;
  stop: (name: string) => Promise<boolean>;
  stopAll: () => Promise<void>;
  /**
   * Last-resort, synchronous cleanup for an `exit` handler: kill the process
   * tree of every stdio child still on record. Safe to call after stopAll().
   */
  killRemainingChildren: () => void;
  /** Namespaced tools of every running child. */
  listTools: () => ChildToolInfo[];
  /** Forward a namespaced tool call to the owning child. */
  callTool: (namespacedName: string, args: Record<string, unknown> | undefined, options?: ToolCallOptions) => Promise<unknown>;
}

export type ChildServerManagerDeps = Readonly<{
  config: WrapperConfig;
  pathSettings?: PathSettings;
  vault: SecretVault;
  secretRequests: SecretRequestService;
  /** Invoked whenever the set of proxied tools changes (start/stop). */
  onToolsChanged?: () => void;
  clientVersion?: string;
  /** How long a proxied tool call may run (default 30 min); see tool-call-options.ts. */
  toolTimeoutMs?: number;
}>;

/** A connected child plus, for stdio children, the pid of its process tree. */
interface Connection {
  client: Client;
  pid?: number;
}

interface ChildRuntime {
  state: ChildState;
  client?: Client;
  /** Pid of the spawned stdio child, kept to kill its whole tree on stop. */
  childPid?: number;
  tools?: Tool[];
  startPromise?: Promise<StartResult>;
  signInUrl?: string;
  lastError?: string;
}

function trace(message: string): void {
  process.stderr.write(`[secure-env] ${message}\n`);
}

function errorMessage(error: unknown): string {
  // Status, tool results and stderr include these errors, so retain their
  // existing text across the SDK's change to typed errors.
  if (error instanceof ProtocolError) {
    return `MCP error ${String(error.code)}: ${error.message}`;
  }
  if (error instanceof SdkError) {
    switch (error.code) {
      case SdkErrorCode.RequestTimeout:
        return `MCP error -32001: ${error.message}`;
      case SdkErrorCode.ConnectionClosed:
        return `MCP error -32000: ${error.message}`;
      case SdkErrorCode.ClientHttpNotImplemented:
      case SdkErrorCode.ClientHttpFailedToOpenStream:
      case SdkErrorCode.ClientHttpFailedToTerminateSession:
      case SdkErrorCode.ClientHttpUnexpectedContent:
        return `Streamable HTTP error: ${error.message}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Remove every secret VALUE from a message before it can reach stderr, the
 * status output, or an error surfaced to the MCP client. Underlying fetch and
 * SDK errors embed the request URL (and sometimes the upstream response
 * body), either of which may carry resolved `${secure:…}` values — plain or
 * percent-encoded.
 */
function redactSecrets(message: string, values: readonly string[]): string {
  return values
    .filter((value) => value.length > 0)
    .reduce(
      (out, value) =>
        out.split(value).join('[secret]').split(encodeURIComponent(value)).join('[secret]'),
      message,
    );
}

export function createChildServerManager(deps: ChildServerManagerDeps): ChildServerManager {
  const { config, vault, secretRequests } = deps;
  const runtimes = new Map<string, ChildRuntime>();
  for (const name of Object.keys(config.servers)) {
    runtimes.set(name, { state: 'stopped' });
  }

  // Shared dispatcher for servers with `insecureTls`; closed on stopAll.
  let insecureDispatcher: Agent | undefined;
  const insecureFetch = (): FetchLike => {
    insecureDispatcher ??= new Agent({ connect: { rejectUnauthorized: false } });
    const dispatcher = insecureDispatcher;
    // npm undici's RequestInit type diverges from the global one the SDK
    // hands us; bridge it on the way in (tsc requires it under
    // exactOptionalPropertyTypes).
    return (url: string | URL, init?: RequestInit) =>
      undiciFetch(url, { ...init, dispatcher } as unknown as Parameters<typeof undiciFetch>[1]);
  };

  const runtime = (name: string): ChildRuntime => {
    const entry = runtimes.get(name);
    if (entry === undefined) {
      throw new Error(
        `Unknown server '${name}'. Configured servers: ${Object.keys(config.servers).join(', ')}`,
      );
    }

    return entry;
  };

  const secretNamesFor = (name: string): string[] => {
    const server = config.servers[name];
    return server === undefined
      ? []
      : collectSecretReferences(server).map((reference) => reference.name);
  };

  /** The revealed secret values for a server, for redaction. Empty when some
   * are missing (nothing revealed — and then nothing can leak either). */
  const secretValuesFor = (name: string): string[] => {
    const names = secretNamesFor(name);
    if (vault.missing(names).length > 0) {
      return [];
    }

    return Object.values(vault.reveal(names));
  };

  const secretFieldsFor = (name: string): SecretField[] => {
    const server = config.servers[name];
    if (server === undefined) {
      return [];
    }

    return collectSecretReferences(server).map((reference) => {
      const meta = config.secrets[reference.name];
      const field: SecretField = {
        name: reference.name,
        input: resolveInputType(reference.name, reference.input, meta),
      };
      return meta?.description === undefined ? field : { ...field, description: meta.description };
    });
  };

  const notifyToolsChanged = (): void => {
    deps.onToolsChanged?.();
  };

  const newClient = (): Client =>
    new Client(
      { name: 'mcp-secure-env-elicit', version: deps.clientVersion ?? '0.0.0' },
      { capabilities: {} },
    );

  /** Connect a fresh client over `transport`, closing it on failure. */
  const connectWith = async (transport: Transport): Promise<Client> => {
    const client = newClient();
    try {
      await client.connect(transport);
      return client;
    } catch (error: unknown) {
      await client.close().catch(() => undefined);
      throw error;
    }
  };

  const connectStdio = async (
    server: StdioServerConfig,
    revealed: Record<string, string>,
  ): Promise<Connection> => {
    // Decrypted values go straight into the spawn call.
    const paths =
      deps.pathSettings?.prepare([
        ...server.args,
        ...Object.values(server.env),
        ...(server.cwd === undefined ? [] : [server.cwd]),
      ]) ?? {};
    const resolved = resolveStdioTemplates(server, revealed, paths);

    const transport = new StdioClientTransport({
      command: server.command,
      args: resolved.args,
      env: { ...getDefaultEnvironment(), ...resolved.env },
      ...(resolved.cwd === undefined ? {} : { cwd: resolved.cwd }),
    });

    const client = await connectWith(transport);
    // Read the pid now: the transport drops its process reference on close,
    // and by then we still need the tree root to kill.
    const pid = transport.pid;
    return pid === null ? { client } : { client, pid };
  };

  const connectRemote = async (
    name: string,
    server: RemoteServerConfig,
    revealed: Record<string, string>,
    secretValues: readonly string[],
  ): Promise<Connection> => {
    const resolved = resolveRemoteTemplates(server, revealed);
    const url = new URL(resolved.url);
    const options = {
      requestInit: { headers: resolved.headers },
      ...(server.insecureTls ? { fetch: insecureFetch() } : {}),
    };

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const sse = (): Transport => new SSEClientTransport(url, options);
    const streamable = (): Transport => new StreamableHTTPClientTransport(url, options);

    if (server.type === 'sse') {
      return { client: await connectWith(sse()) };
    }

    // `http`/`https`: modern transport first, SSE as a compatibility fallback
    // (the MCP-recommended client behaviour during the migration period).
    let primaryFailure: string;
    try {
      return { client: await connectWith(streamable()) };
    } catch (error: unknown) {
      primaryFailure = redactSecrets(errorMessage(error), secretValues);
      trace(`streamable http failed for '${name}' (${primaryFailure}); falling back to SSE`);
    }

    try {
      return { client: await connectWith(sse()) };
    } catch (error: unknown) {
      // Surface both attempts: the streamable error usually carries the real
      // root cause (bad token, TLS, DNS), the SSE one just echoes it worse.
      throw new Error(
        `Streamable HTTP: ${primaryFailure}; SSE fallback: ${redactSecrets(errorMessage(error), secretValues)}`,
      );
    }
  };

  const spawn = async (name: string): Promise<StartResult> => {
    const server = config.servers[name];
    if (server === undefined) {
      throw new Error(`Unknown server '${name}'`);
    }

    const entry = runtime(name);
    // Decrypt once, at the last possible moment; the values double as the
    // redaction list for every error path below.
    const revealed = vault.reveal(secretNamesFor(name));
    const secretValues = Object.values(revealed);

    try {
      const { client, pid } =
        server.type === 'stdio'
          ? await connectStdio(server, revealed)
          : await connectRemote(name, server, revealed, secretValues);

      try {
        // The wrapper exposes the first page, as it did before the SDK's
        // listTools helper began following cursors automatically.
        const { tools } = await client.request({ method: 'tools/list' });
        entry.state = 'running';
        entry.client = client;
        if (pid === undefined) {
          delete entry.childPid;
        } else {
          entry.childPid = pid;
        }
        entry.tools = tools;
      } catch (error: unknown) {
        await client.close().catch(() => undefined);
        killProcessTree(pid);
        throw error;
      }

      // A child that dies on its own (crashed process, dropped connection)
      // must not stay 'running': mark it, drop its tools, and let a later
      // secure_env_start reconnect it. A deliberate stop() clears
      // entry.client first, so the guard keeps this from firing then.
      client.onclose = () => {
        if (entry.client !== client) {
          return;
        }

        delete entry.client;
        delete entry.tools;
        delete entry.childPid;
        entry.state = 'error';
        entry.lastError = 'Connection closed unexpectedly; start the server again to reconnect.';
        trace(`server '${name}' connection closed unexpectedly`);
        notifyToolsChanged();
      };

      delete entry.signInUrl;
      delete entry.lastError;
      trace(`server '${name}' started with ${String(entry.tools.length)} tool(s)`);
      notifyToolsChanged();
      return {
        ok: true,
        serverName: name,
        tools: entry.tools.map((tool) => `${name}${TOOL_SEPARATOR}${tool.name}`),
        alreadyRunning: false,
      };
    } catch (error: unknown) {
      const message = redactSecrets(errorMessage(error), secretValues);
      entry.state = 'error';
      entry.lastError = message;
      delete entry.client;
      delete entry.tools;
      delete entry.childPid;
      trace(`server '${name}' failed to start: ${message}`);
      throw new Error(`Server '${name}' failed to start: ${message}`);
    }
  };

  const startOnce = async (name: string): Promise<StartResult> => {
    const entry = runtime(name);
    const fields = secretFieldsFor(name);
    const resolution: SecretResolution = await secretRequests.requestSecrets(name, fields);

    if (!resolution.ok) {
      entry.state = 'stopped';
      entry.signInUrl = resolution.url;
      return resolution;
    }

    delete entry.signInUrl;
    return spawn(name);
  };

  // Async so that validation failures reject instead of throwing synchronously.
  const ensureStarted = async (name: string): Promise<StartResult> => {
    const entry = runtime(name);

    if (entry.state === 'running' && entry.client !== undefined) {
      return {
        ok: true,
        serverName: name,
        tools: (entry.tools ?? []).map((tool) => `${name}${TOOL_SEPARATOR}${tool.name}`),
        alreadyRunning: true,
      };
    }

    if (entry.startPromise !== undefined) {
      return entry.startPromise;
    }

    entry.state = 'starting';
    const start = startOnce(name).finally(() => {
      delete entry.startPromise;
      if (runtime(name).state === 'starting') {
        runtime(name).state = 'stopped';
      }
    });
    entry.startPromise = start;
    return start;
  };

  const stop = async (name: string): Promise<boolean> => {
    const entry = runtime(name);

    // A start may be mid-connect (client not yet assigned): wait for it to
    // settle so its child cannot outlive the stop.
    if (entry.startPromise !== undefined) {
      await entry.startPromise.catch(() => undefined);
    }

    if (entry.client === undefined) {
      return false;
    }

    const client = entry.client;
    const pid = entry.childPid;
    delete entry.client;
    delete entry.tools;
    delete entry.childPid;
    entry.state = 'stopped';
    await client.close().catch((error: unknown) => {
      trace(`closing '${name}': ${errorMessage(error)}`);
    });
    // The SDK kills the direct child only. On Windows a child launched via
    // npx/cmd.exe would otherwise leave its own grandchildren behind.
    killProcessTree(pid);
    trace(`server '${name}' stopped`);
    notifyToolsChanged();
    return true;
  };

  const killRemainingChildren = (): void => {
    for (const entry of runtimes.values()) {
      const pid = entry.childPid;
      delete entry.childPid;
      killProcessTree(pid);
    }
  };

  const stopAll = async (): Promise<void> => {
    await Promise.all([...runtimes.keys()].map((name) => stop(name)));
    if (insecureDispatcher !== undefined) {
      await insecureDispatcher.close().catch(() => undefined);
      insecureDispatcher = undefined;
    }
  };

  const status = (): ChildStatus[] =>
    [...runtimes.entries()].map(([name, entry]) => {
      const server = config.servers[name];
      const missing = vault.missing(secretFieldsFor(name).map((field) => field.name));
      const base: ChildStatus = {
        name,
        state: entry.state,
        transport: server?.type ?? 'stdio',
        autoStart: server?.autoStart ?? false,
        missingSecrets: missing,
      };
      return {
        ...base,
        ...(entry.signInUrl === undefined ? {} : { signInUrl: entry.signInUrl }),
        ...(entry.tools === undefined ? {} : { toolCount: entry.tools.length }),
        ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
      };
    });

  const listTools = (): ChildToolInfo[] => {
    const tools: ChildToolInfo[] = [];
    for (const [name, entry] of runtimes.entries()) {
      if (entry.state !== 'running' || entry.tools === undefined) {
        continue;
      }

      for (const tool of entry.tools) {
        tools.push({
          serverName: name,
          name: `${name}${TOOL_SEPARATOR}${tool.name}`,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          inputSchema: tool.inputSchema,
        });
      }
    }

    return tools;
  };

  const toolTimeoutMs = deps.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  const callTool = async (
    namespacedName: string,
    args: Record<string, unknown> | undefined,
    options?: ToolCallOptions,
  ): Promise<unknown> => {
    const separatorIndex = namespacedName.indexOf(TOOL_SEPARATOR);
    if (separatorIndex <= 0) {
      throw new Error(`Unknown tool '${namespacedName}'`);
    }

    const serverName = namespacedName.slice(0, separatorIndex);
    const toolName = namespacedName.slice(separatorIndex + TOOL_SEPARATOR.length);
    const entry = runtime(serverName);

    if (entry.state !== 'running' || entry.client === undefined) {
      throw new Error(
        `Server '${serverName}' is not running. Call secure_env_start with {"server": "${serverName}"} first.`,
      );
    }

    try {
      const toolDefinition = entry.tools?.find((tool) => tool.name === toolName);
      if (
        toolDefinition?.execution?.taskSupport === 'required' &&
        entry.client.getServerCapabilities()?.tasks?.requests?.tools?.call !== undefined
      ) {
        throw new ProtocolError(
          INVALID_REQUEST,
          `Tool "${toolName}" requires task-based execution. Use client.experimental.tasks.callToolStream() instead.`,
        );
      }
      // No `toolDefinition` on purpose: with it the 2.x client compiles the child's DECLARED outputSchema and
      // validates structured results against it inside the wrapper; a child whose outputSchema is malformed would
      // then fail on EVERY call ("has an invalid outputSchema"). Without it the client looks up its tools/list
      // cache, which the raw tools/list request above does not fill, so results are forwarded as in 1.x.
      return await entry.client.callTool(
        { name: toolName, arguments: args ?? {} },
        toolCallRequestOptions(toolTimeoutMs, options),
      );
    } catch (error: unknown) {
      // Mid-session transport errors can echo the request URL or upstream
      // response bodies; scrub the server's secret values before the message
      // reaches the MCP client.
      throw new Error(redactSecrets(errorMessage(error), secretValuesFor(serverName)));
    }
  };

  return {
    names: () => [...runtimes.keys()],
    status,
    ensureStarted,
    stop,
    stopAll,
    killRemainingChildren,
    listTools,
    callTool,
  };
}
