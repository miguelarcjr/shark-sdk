import { z } from 'zod';
import { defineTool, type ToolDefinition } from '../tools/tool-registry.js';
import { CronToolHandler } from './cron-tool-handler.js';
import { CronScheduler } from './cron-scheduler.js';

export * from './cron-types.js';
export * from './cron-storage.js';
export * from './cron-scheduler.js';
export * from './cron-executor.js';
export * from './cron-tool-handler.js';
export * from './cron-delivery-mirror.js';

export function createCronTool(
  handlerOrScheduler?: CronToolHandler | CronScheduler
): ToolDefinition<any> {
  const handler =
    handlerOrScheduler instanceof CronToolHandler
      ? handlerOrScheduler
      : new CronToolHandler({ scheduler: handlerOrScheduler });

  return defineTool({
    name: 'cronjob',
    description: 'Gerencia tarefas agendadas autônomas (create, list, update, pause, resume, run, remove)',
    schema: z.object({
      action: z.enum(['create', 'list', 'update', 'pause', 'resume', 'run', 'remove']),
      id: z.string().optional(),
      name: z.string().optional(),
      schedule: z.string().optional(),
      prompt: z.string().optional(),
      script: z.string().optional(),
      monitor_script: z.string().optional(),
      no_agent: z.boolean().optional(),
      skills: z.array(z.string()).optional(),
      deliver: z.string().optional(),
      attach_to_session: z.boolean().optional()
    }),
    execute: async (args, ctx) => {
      handler.setOrigin('cli', ctx.sessionId, ctx.projectRoot);
      const res = await handler.handleAction(args);
      if (!res.success) {
        return `[Action cronjob(${args.action}) Failed]: ${res.message}`;
      }
      return `[Action cronjob(${args.action}) Success]: ${res.message}\n${
        res.jobs ? JSON.stringify(res.jobs, null, 2) : res.job ? JSON.stringify(res.job, null, 2) : ''
      }`.trim();
    }
  });
}
