import type { AgentInboundEvent, AgentOutboundEvent } from '../events.js';

export interface AgentChannelAdapter {
  readonly channelId: string;
  emit(event: AgentOutboundEvent): Promise<void> | void;
  onInbound(handler: (event: AgentInboundEvent) => Promise<void>): void;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

export interface ConsoleAdapterOptions {
  auto?: boolean;
  silent?: boolean;
}

/**
 * Lightweight console adapter for logging agent progress in headless / bot environments.
 */
export class ConsoleAdapter implements AgentChannelAdapter {
  readonly channelId = 'cli';
  private inboundHandler?: (event: AgentInboundEvent) => Promise<void>;
  private isAuto: boolean;
  private silent: boolean;

  constructor(options: ConsoleAdapterOptions = {}) {
    this.isAuto = options.auto ?? true;
    this.silent = options.silent ?? false;
  }

  public onInbound(handler: (event: AgentInboundEvent) => Promise<void>): void {
    this.inboundHandler = handler;
  }

  public async dispatchUserText(text: string, sessionId: string = 'cli:local'): Promise<void> {
    if (!this.inboundHandler) return;
    await this.inboundHandler({
      type: 'user_message',
      sessionId,
      text,
      role: 'user',
      origin: { channelId: 'cli', senderId: 'local' }
    });
  }

  public emit(event: AgentOutboundEvent): void {
    if (this.silent) return;
    switch (event.type) {
      case 'text_delta':
        process.stdout.write(event.delta);
        break;
      case 'reasoning_delta':
        console.log(event.delta);
        break;
      case 'tool_progress':
        if (event.status === 'starting') {
          console.log(`⚙️ [${event.toolName}] ${event.details || 'running...'}`);
        } else if (event.status === 'failed') {
          console.error(`❌ [${event.toolName}] failed: ${event.error || event.details || ''}`);
        }
        break;
      case 'action_approval_request':
        if (this.isAuto) {
          this.inboundHandler?.({
            type: 'action_approval_response',
            sessionId: event.sessionId,
            approvalId: event.approvalId,
            decision: 'approved'
          });
        }
        break;
      case 'turn_completed':
        console.log(`✔ Turn Completed [${event.sessionId}]: ${event.summary}`);
        break;
      case 'turn_interrupted':
        console.warn(`🛑 Turn Interrupted [${event.sessionId}]: ${event.reason}`);
        break;
    }
  }
}

export { ConsoleAdapter as CliAdapter };

export { splitWhatsAppMessage } from './chunker.js';
export {
  WhatsAppAdapter,
  type WhatsAppAdapterOptions,
  type WhatsAppMediaPayload,
  type WhatsAppTransport
} from './whatsapp-adapter.js';
export {
  SessionWorkspaceManager,
  DEFAULT_WHATSAPP_SOUL,
  type SessionWorkspaceManagerOptions,
  type WorkspaceResolution
} from './session-workspace-manager.js';
