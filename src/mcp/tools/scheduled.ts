import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { cancelScheduledJob, listScheduledJobs, rescheduleJob } from '../../core/scheduler.js';
import { accountParam, resolveAccounts } from '../accountArg.js';
import { READ_ONLY, run, type Deps } from './util.js';

export function registerScheduledTools(server: McpServer, deps: Deps): void {
  server.registerTool(
    'list_scheduled_messages',
    {
      title: 'List scheduled messages',
      description:
        'Multi-account Gmail. List scheduled emails (pending, sent, failed or cancelled) for one account or "all".',
      inputSchema: z.object({
        account: accountParam,
        status: z
          .enum(['pending', 'sent', 'failed', 'cancelled', 'all'])
          .default('all')
          .describe('Filter by status (default "all").'),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        const accts = await resolveAccounts(args.account, true, deps.loadConfig);
        const isAll = args.account.trim().toLowerCase() === 'all';
        const messages = await listScheduledJobs(
          {
            accountId: isAll ? undefined : accts[0].id,
            status: args.status,
          },
          { loadConfig: deps.loadConfig },
        );
        return isAll ? { messages } : { account: accts[0].name, messages };
      }),
  );

  server.registerTool(
    'reschedule_message',
    {
      title: 'Reschedule message',
      description:
        'Multi-account Gmail. Change the scheduled send time of a pending or failed scheduled email (account "all" is not allowed).',
      inputSchema: z.object({
        account: accountParam,
        id: z.string().min(1).describe('Scheduled message id from send_message, reply, or list_scheduled_messages.'),
        sendAt: z
          .string()
          .min(1)
          .describe(
            'New ISO 8601 date-time with timezone (for example "2026-12-12T14:00:00+03:00" or "2026-12-12T11:00:00Z").',
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const [acct] = await resolveAccounts(args.account, false, deps.loadConfig);
        const job = await rescheduleJob(
          args.id,
          args.sendAt,
          { accountId: acct.id },
          { loadConfig: deps.loadConfig, spawnWorker: deps.spawnWorker },
        );
        return { rescheduled: true, ...job };
      }),
  );

  server.registerTool(
    'cancel_scheduled_message',
    {
      title: 'Cancel scheduled message',
      description:
        'Multi-account Gmail. Cancel a pending scheduled email so it will not be sent (account "all" is not allowed). Does not delete anything in Gmail.',
      inputSchema: z.object({
        account: accountParam,
        id: z.string().min(1).describe('Scheduled message id from send_message, reply, or list_scheduled_messages.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const [acct] = await resolveAccounts(args.account, false, deps.loadConfig);
        const job = await cancelScheduledJob(args.id, { accountId: acct.id }, { loadConfig: deps.loadConfig });
        return { cancelled: true, ...job };
      }),
  );
}
