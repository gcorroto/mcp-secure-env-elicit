// Minimal child MCP server used by the integration tests. Exposes one `echo`
// tool that returns its argument together with the FIXTURE_SECRET env var, so
// tests can assert that resolved secrets reach the child's environment.
import { writeFileSync } from 'node:fs';

import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

// Lets the shutdown test find this process and assert that it dies with the
// wrapper instead of being orphaned.
if (process.env.FIXTURE_PID_FILE) {
  writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid), 'utf8');
}

const server = new McpServer({ name: 'echo-fixture', version: '0.0.1' });

server.registerTool(
  'echo',
  {
    description: 'Echo the message back together with FIXTURE_SECRET.',
    inputSchema: fromJsonSchema(
      z.toJSONSchema(z.object({ message: z.string() }), { target: 'draft-7', io: 'input' }),
    ),
  },
  ({ message }) => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({ message, secret: process.env.FIXTURE_SECRET ?? null }),
      },
    ],
  }),
);

serveStdio(() => server);
