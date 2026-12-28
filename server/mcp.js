// MCP tools (bus_*) + streamable HTTP transport mounted at /mcp.
// Session management follows the SDK's stateful Streamable HTTP pattern:
// a transport + server per MCP session, keyed by the mcp-session-id header.
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as bus from './bus.js';

const IDLE_MS = 30 * 60_000; // close sessions idle for 30 min
const MAX_SESSIONS = 100;

/** sessions: Map<sessionId, { transport, server, open, lastActive }> */
const sessions = new Map();

function json(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

// Tool errors are returned as MCP tool errors, never thrown crashes.
function toolError(err) {
  const message =
    err instanceof bus.BusError
      ? err.message
      : err && err.message
        ? String(err.message)
        : String(err);
  return { content: [{ type: 'text', text: message }], isError: true };
}

function createServer() {
  const server = new McpServer({ name: 'agent-bus', version: bus.VERSION });

  server.registerTool(
    'bus_register',
    {
      description:
        'Register (or refresh) a session on the local agent bus. Upserts by name and refreshes last_seen.',
      inputSchema: {
        name: z.string().describe('Session identifier, e.g. opencode-main'),
        app: z.string().describe('App kind: opencode, kilo, other'),
        role: z.string().optional().describe('Free-form role, e.g. tester, coder'),
      },
    },
    async (args) => {
      try {
        const session = bus.register(args);
        return json({ session, pending: bus.pendingCount(session.name) });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    'bus_send',
    {
      description:
        'Send a message to another session on the bus. Errors if the target session is unknown.',
      inputSchema: {
        from: z.string().describe('Sender session name'),
        to: z.string().describe('Target session name (must be registered)'),
        subject: z.string().optional().describe('Optional subject line'),
        body: z.string().describe('Message body'),
      },
    },
    async (args) => {
      try {
        return json({ ok: true, message: bus.send(args) });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    'bus_inbox',
    {
      description:
        'Fetch messages for a session. Marks fetched messages read unless unread_only is set.',
      inputSchema: {
        session: z.string().describe('Session name whose inbox to fetch'),
        unread_only: z
          .boolean()
          .optional()
          .describe('Only return unread messages (does not mark read)'),
        limit: z.number().int().optional().describe('Max messages, default 100'),
      },
    },
    async (args) => {
      try {
        const messages = bus.inbox({
          session: args.session,
          unread: args.unread_only === true,
          limit: args.limit,
        });
        return json({ messages });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    'bus_wait',
    {
      description:
        'Long-poll for a new message to a session (up to 60 s). Returns { message } or { message: null }.',
      inputSchema: {
        session: z.string().describe('Session name to wait for'),
        timeout_s: z
          .number()
          .optional()
          .describe('Timeout in seconds, default 30, max 60'),
      },
    },
    async (args) => {
      try {
        const message = await bus.wait(args.session, args.timeout_s);
        return json({ message });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    'bus_ack',
    {
      description: 'Acknowledge messages for a session (marks them read + acked).',
      inputSchema: {
        session: z.string().describe('Target session name'),
        ids: z.array(z.number().int()).describe('Message ids to ack'),
      },
    },
    async (args) => {
      try {
        return json({ acked: bus.ack(args) });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    'bus_sessions',
    {
      description: 'List all known sessions with online status.',
      inputSchema: {},
    },
    async () => {
      try {
        return json({ sessions: bus.sessions() });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  return server;
}

function trackResponse(session, res) {
  if (!res.socket || res.destroyed) return;
  session.open++;
  res.on('close', () => {
    session.open--;
    session.lastActive = Date.now();
  });
}

// Close sessions with nothing open and no activity for IDLE_MS.
let sweeper = null;
function ensureSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, s] of sessions) {
      if (s.open === 0 && s.lastActive < cutoff) {
        sessions.delete(id);
        s.transport.close().catch(() => {});
        s.server.close().catch(() => {});
      }
    }
    if (sessions.size === 0 && sweeper) {
      clearInterval(sweeper);
      sweeper = null;
    }
  }, 60_000);
  sweeper.unref?.();
}

async function postHandler(req, res) {
  const sessionId = req.headers['mcp-session-id'];
  try {
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    let transport;
    if (existing) {
      // Reuse the existing transport (already connected to its server).
      transport = existing.transport;
      trackResponse(existing, res);
    } else if (!sessionId && isInitializeRequest(req.body)) {
      if (sessions.size >= MAX_SESSIONS) {
        res
          .status(503)
          .json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Too many open sessions' },
            id: null,
          });
        return;
      }
      const server = createServer();
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, {
            transport,
            server,
            open: 0,
            lastActive: Date.now(),
          });
          ensureSweeper();
        },
      });
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && sessions.has(sid)) sessions.delete(sid);
      };
      // Connect BEFORE handling the request so responses flow back.
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    } else if (sessionId) {
      // Unknown or expired session — the client should start a new session.
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found' },
        id: null,
      });
      return;
    } else {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
      return;
    }
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('Error handling MCP request:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
}

async function sessionScopedHandler(req, res) {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId) {
    res.status(400).send('Missing session ID');
    return;
  }
  const session = sessions.get(sessionId);
  if (!session) {
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
    return;
  }
  try {
    trackResponse(session, res);
    await session.transport.handleRequest(req, res);
  } catch (error) {
    console.error('Error handling MCP request:', error);
    if (!res.headersSent) {
      res.status(500).send('Error processing request');
    }
  }
}

/** Mount POST/GET/DELETE /mcp on the express app. */
export function mountMcp(app) {
  app.post('/mcp', postHandler);
  app.get('/mcp', sessionScopedHandler); // SSE stream for server-initiated messages
  app.delete('/mcp', sessionScopedHandler); // session termination
}

/** Close all MCP sessions (graceful shutdown). */
export async function closeMcp() {
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  for (const [id, s] of sessions) {
    sessions.delete(id);
    try {
      await s.transport.close();
      await s.server.close();
    } catch {
      /* best effort */
    }
  }
}
