import * as path from 'node:path';
import { StateDB } from '../memory/state-db.js';
import { HistoryManager } from '../memory/history-manager.js';
import type { CronJob } from './cron-types.js';

export interface MirrorDeliveryOptions {
  job: CronJob;
  deliveredText: string;
  deliverySuccess: boolean;
  projectRoot?: string;
  stateDb?: StateDB;
  resolveConversationId?: (conversationKey: string) => Promise<string | undefined>;
}

export class CronDeliveryMirror {
  public static async mirrorToSession(options: MirrorDeliveryOptions): Promise<boolean> {
    const { job, deliveredText, deliverySuccess } = options;

    if (!deliverySuccess) {
      return false;
    }

    if (!deliveredText || deliveredText.includes('[SILENT]') || deliveredText.includes('NO_REPLY')) {
      return false;
    }

    if (job.deliver === 'local' || job.deliver === 'all') {
      return false;
    }

    const isEligible = job.deliver === 'origin' || job.attach_to_session === true;
    if (!isEligible) {
      return false;
    }

    const originChannel = job.origin_channel || 'cli';
    const originRecipientId = job.origin_recipient_id || 'local';
    const sessionId = originChannel === 'cli' ? 'default' : `${originChannel}:dm:${originRecipientId}`;

    const jobDisplayName = job.name || job.id;
    const formattedContent = `[Cron delivery: ${jobDisplayName}]\n${deliveredText}`;

    try {
      const dbPath = options.projectRoot ? path.join(options.projectRoot, '.shark', 'state.db') : undefined;
      const stateDb = options.stateDb || new StateDB(dbPath);
      stateDb.recordMessage(sessionId, 'user', formattedContent);
      if (!options.stateDb) {
        stateDb.close();
      }
    } catch {}

    if (options.resolveConversationId) {
      try {
        const conversationKey = `session_${sessionId}`;
        const conversationId = await options.resolveConversationId(conversationKey);
        if (conversationId) {
          await HistoryManager.appendMessage(
            conversationId,
            { role: 'user', content: formattedContent },
            options.projectRoot
          );
          const rawHistory = await HistoryManager.getRawHistory(conversationId, options.projectRoot);
          rawHistory.push({ role: 'user', content: formattedContent });
          await HistoryManager.saveRawHistory(conversationId, rawHistory, options.projectRoot);
        }
      } catch {}
    }

    return true;
  }
}

