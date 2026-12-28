#!/usr/bin/env node
// stdio MCP bridge: exposes the same six bus_* tools over stdio for MCP
// clients that can't do HTTP MCP. Implements them by calling the running
// daemon's REST API (http://127.0.0.1:4789 by default, BUS_URL to override).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE = (process.env.BUS_URL || 'http://127.0.0.1:4789').replace(/\/+$/, '');

const server = new McpServer({ name: 'agent-bus-stdio', version: '0.1.0' });

class ToolError extends Error {}

async function call(method, p, body, timeoutMs = 70_000) {
  let res;
  try {
    res = await fetch(`${BASE}${p}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err && err.name === 'TimeoutError'
      ? `timed out after ${timeoutMs} ms`
      : (err && err.cause ? err.cause.message || err.cause.code : err.message);
    throw new ToolError(
      `agent-bus daemon not reachable at ${BASE} (${reason}). ` +
      `Start it with "npm start" in the agent-bus directory, or set BUS_URL.`
    );
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const msg = data && data.error ? data.error : `HTTP ${res.status}`;
    throw new ToolError(msg);
  }
  return data;
}

function text(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function toolError(err) {
  return {
    content: [{ type: 'text', text: err instanceof ToolError ? err.message : String(err && err.message ? err.message : err) }],
    isError: true,
  };
}

function def(name, description, shape, handler) {
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      return text(await handler(args || {}));
    } catch (err) {
      return toolError(err);
    }
  });
}

def(
  'bus_register',
  'Register (or refresh) this session on the local agent bus. Upserts by name.',
  {
    name: z.string().describe('Session identifier, e.g. opencode-main'),
    app: z.string().describe('App kind: opencode, kilo, other'),
    role: z.string().optional().describe('Free-form role, e.g. tester, coder'),
    wake_session_id: z
      .string()
      .optional()
      .describe('OpenCode session id to wake on new messages (app must be opencode)'),
  },
  (a) => call('POST', '/api/register', a)
);

def(
  'bus_send',
  'Send a message to another session on the bus. Errors if the target session is unknown.',
  {
    from: z.string().describe('Sender session name'),
    to: z.string().describe('Target session name (must be registered)'),
    subject: z.string().optional().describe('Optional subject line'),
    body: z.string().describe('Message body'),
  },
  (a) => call('POST', '/api/send', a)
);

def(
  'bus_inbox',
  'Fetch messages for a session. Marks fetched messages read unless unread_only.',
  {
    session: z.string().describe('Session name whose inbox to fetch'),
    unread_only: z.boolean().optional().describe('Only return unread messages (no read marking)'),
    limit: z.number().int().optional().describe('Max messages, default 100'),
  },
  (a) =>
    call(
      'GET',
      `/api/inbox?session=${encodeURIComponent(a.session)}` +
        (a.unread_only ? '&unread=1' : '') +
        (a.limit ? `&limit=${encodeURIComponent(String(a.limit))}` : '')
    )
);

def(
  'bus_wait',
  'Long-poll for a new message to a session (<=60 s). Returns { message } or { message: null }.',
  {
    session: z.string().describe('Session name to wait for'),
    timeout_s: z.number().optional().describe('Timeout in seconds, default 30, max 60'),
  },
  (a) =>
    call(
      'GET',
      `/api/wait?session=${encodeURIComponent(a.session)}` +
        (a.timeout_s !== undefined ? `&timeout=${encodeURIComponent(String(a.timeout_s))}` : '')
    )
);

def(
  'bus_ack',
  'Acknowledge messages (marks them read + acked) for a session.',
  {
    session: z.string().describe('Target session name'),
    ids: z.array(z.number().int()).describe('Message ids to ack'),
  },
  (a) => call('POST', '/api/ack', a)
);

def(
  'bus_sessions',
  'List all known sessions with online status.',
  {},
  () => call('GET', '/api/sessions')
);

async function main() {
  // Fail fast with a clear message if the daemon is down.
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.error(
      `agent-bus daemon not reachable at ${BASE} (${err.message}). ` +
      `Start it with "npm start" in the agent-bus directory, or set BUS_URL.`
    );
    process.exit(1);
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(`mcp-stdio failed: ${err.message}`);
  process.exit(1);
});
