import { homedir } from 'node:os';
import { join } from 'node:path';
import { combinedStatus, mergeMcpServer } from './jsonMerge.js';
import { stdioLaunchSpec, type LaunchSpec } from './launch.js';

export function antigravityConfigPath(): string {
  return join(process.env.USERPROFILE || homedir(), '.gemini', 'config', 'mcp_config.json');
}

export const antigravityStatus = (command: string = stdioLaunchSpec().command) =>
  combinedStatus([antigravityConfigPath()], command);

// mergeMcpServer creates the .gemini/config folder when it is missing.
export async function addToAntigravity(spec: LaunchSpec) {
  const path = antigravityConfigPath();
  return { path, ...(await mergeMcpServer(path, 'mcpServers', 'multiple-gmail', spec)) };
}
