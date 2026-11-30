import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { expect, it, vi } from 'vitest';

import { createMcpServer } from '../src/adapters/mcp/create-mcp-server.js';
import type { ChildServerManager } from '../src/application/child-server-manager.js';

it('preserves management and child tool schemas and returns argument errors as tool results', async () => {
  const childSchema = {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Message to echo.' },
      count: { type: 'integer', default: 1, description: 'Number of times to echo.' },
    },
    required: ['message'],
    additionalProperties: false,
  };
  const children: ChildServerManager = {
    names: () => ['echo'],
    status: () => [],
    ensureStarted: vi.fn(),
    stop: vi.fn(),
    stopAll: vi.fn(),
    killRemainingChildren: vi.fn(),
    listTools: () => [
      {
        serverName: 'echo',
        name: 'echo__echo',
        description: 'Echo a message.',
        inputSchema: childSchema,
      },
    ],
    callTool: vi.fn(),
  };
  const server = createMcpServer({ children, version: '0.0.0' });
  const client = new Client({ name: 'contract-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'secure_env_status',
      'secure_env_start',
      'secure_env_stop',
      'echo__echo',
    ]);
    expect(tools[1]?.inputSchema).toEqual({
      type: 'object',
      properties: {
        server: {
          type: 'string',
          description: 'Name of the configured server, as listed by secure_env_status.',
        },
      },
      required: ['server'],
      additionalProperties: false,
    });
    expect(tools[3]).toEqual({
      name: 'echo__echo',
      description: '[echo] Echo a message.',
      inputSchema: childSchema,
    });
    await expect(
      client.callTool({ name: 'secure_env_start', arguments: { server: 42 } }),
    ).resolves.toMatchObject({ isError: true });
    expect(children.ensureStarted).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});
