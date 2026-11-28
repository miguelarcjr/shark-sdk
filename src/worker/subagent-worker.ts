import { SharkAgent } from '../agent/shark-agent.js';
import { createProviderFromConfig } from '../providers/config-loader.js';
import { codingToolsPreset } from '../tools/coding-tools-preset.js';

export interface SubagentWorkerConfig {
  id?: string;
  role?: string;
  prompt?: string;
  projectRoot?: string;
}

/**
 * Headless Subagent & Cron Worker Entrypoint for shark-sdk.
 * Used when `isolation: 'process'` is configured on a SharkAgent or CronExecutor,
 * replacing the legacy CLI dependency on `dist/bin/shark.js`.
 */
export async function runSubagentWorker(customConfig?: SubagentWorkerConfig): Promise<void> {
  const id = customConfig?.id || process.env.SHARK_SUBAGENT_ID || `subagent_${process.pid}`;
  const role = customConfig?.role || process.env.SHARK_SUBAGENT_ROLE || 'Specialist Subagent';
  const prompt = customConfig?.prompt || process.env.SHARK_SUBAGENT_PROMPT;
  const projectRoot = customConfig?.projectRoot || process.env.SHARK_PROJECT_ROOT || process.cwd();

  if (process.send) {
    process.send({
      type: 'subagent_worker_ready',
      pid: process.pid,
      id
    });
  }

  if (!prompt) {
    return;
  }

  try {
    const provider = createProviderFromConfig({ projectRoot });
    const agent = new SharkAgent({
      name: id,
      role,
      projectRoot,
      provider,
      tools: codingToolsPreset({ enableCron: false }),
      autoApprove: true,
      skipMemorySnapshot: true,
      learningLoop: false
    });

    const result = await agent.run(prompt, { sessionId: id, autoApprove: true });
    if (process.send) {
      process.send({
        type: result.success ? 'subagent_completed' : 'subagent_failed',
        id,
        summary: result.summary,
        error: result.error
      });
    }
  } catch (err: any) {
    if (process.send) {
      process.send({
        type: 'subagent_failed',
        id,
        error: err?.message || String(err)
      });
    }
  }
}

if (process.env.SHARK_SUBAGENT_PROMPT) {
  void runSubagentWorker();
}
