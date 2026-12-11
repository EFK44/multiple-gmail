import { McpServer } from '@modelcontextprotocol/server';
import { loadConfig } from '../core/config.js';
import { getGmail } from '../gmail/client.js';
import { VERSION } from '../version.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerComposeTools } from './tools/compose.js';
import { registerLabelTools } from './tools/labels.js';
import { registerReadTools } from './tools/read.js';
import { registerScheduledTools } from './tools/scheduled.js';
import type { Deps } from './tools/util.js';

// A fresh server per call: the HTTP transport builds one per request. Deps are injectable for tests.
// attachments: false hides local-file attachments (server mode, where paths would point at the server's disk).
export function buildMcpServer(deps: Partial<Deps> & { attachments?: boolean } = {}): McpServer {
  const d: Deps = {
    getGmail: deps.getGmail ?? getGmail,
    loadConfig: deps.loadConfig ?? loadConfig,
    ...(deps.spawnWorker ? { spawnWorker: deps.spawnWorker } : {}),
  };
  const server = new McpServer({ name: 'multiple-gmail', version: VERSION });
  registerAccountTools(server, d);
  registerReadTools(server, d);
  registerComposeTools(server, d, { attachments: deps.attachments ?? true });
  registerLabelTools(server, d);
  registerScheduledTools(server, d);
  return server;
}
