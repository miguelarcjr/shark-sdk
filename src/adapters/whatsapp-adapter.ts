import path from 'node:path';
import type { AgentChannelAdapter } from './index.js';
import type { AgentInboundEvent, AgentOutboundEvent } from '../events.js';
import { splitWhatsAppMessage } from './chunker.js';

export interface WhatsAppMediaPayload {
  filePath: string;
  mimeType: string;
  caption?: string;
  fileName?: string;
}

export interface WhatsAppTransport {
  sendText(chatId: string, text: string): Promise<void>;
  sendMedia?(chatId: string, media: WhatsAppMediaPayload): Promise<void>;
  editMessage?(chatId: string, messageId: string, text: string): Promise<void>;
  setPresence?(chatId: string, presence: 'composing' | 'recording' | 'paused'): Promise<void>;
  markRead?(chatId: string, messageKey: any): Promise<void>;
  onRawMessage(handler: (chatId: string, text: string, senderId: string) => void): void;
}

export interface WhatsAppAdapterOptions {
  debounceMs?: number;
  throttleMs?: number;
}

export class WhatsAppAdapter implements AgentChannelAdapter {
  readonly channelId = 'whatsapp';
  private inboundHandler?: (event: AgentInboundEvent) => Promise<void>;
  private debounceBuffers = new Map<string, { timer: any; messages: string[] }>();
  private debounceMs: number;

  constructor(
    private transport: WhatsAppTransport,
    options: WhatsAppAdapterOptions = {}
  ) {
    this.debounceMs = options.debounceMs ?? 800;
    this.transport.onRawMessage((chatId, text, senderId) => {
      this.receiveRawFromTransport(chatId, text, senderId);
    });
  }

  public onInbound(handler: (event: AgentInboundEvent) => Promise<void>): void {
    this.inboundHandler = handler;
  }

  public receiveRawFromTransport(chatId: string, text: string, senderId: string = chatId) {
    const trimmed = text.trim();

    if (trimmed === '/stop' || trimmed === '/abort') {
      this.inboundHandler?.({
        type: 'abort_command',
        sessionId: `whatsapp:dm:${chatId}`,
        reason: 'user_requested_via_whatsapp'
      });
      return;
    }

    if (trimmed.startsWith('/')) {
      this.inboundHandler?.({
        type: 'user_message',
        sessionId: `whatsapp:dm:${chatId}`,
        text: trimmed,
        role: 'user',
        origin: { channelId: 'whatsapp', senderId }
      });
      return;
    }

    const existing = this.debounceBuffers.get(chatId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.messages.push(text);
    } else {
      this.debounceBuffers.set(chatId, {
        messages: [text],
        timer: null
      });
    }

    const buffer = this.debounceBuffers.get(chatId)!;
    buffer.timer = setTimeout(() => {
      const combined = buffer.messages.join('\n');
      this.debounceBuffers.delete(chatId);
      this.inboundHandler?.({
        type: 'user_message',
        sessionId: `whatsapp:dm:${chatId}`,
        text: combined,
        role: 'user',
        origin: { channelId: 'whatsapp', senderId }
      });
    }, this.debounceMs);
  }

  public async emit(event: AgentOutboundEvent): Promise<void> {
    if (!event.sessionId.startsWith('whatsapp:dm:')) {
      return;
    }
    const chatId = event.sessionId.replace(/^whatsapp:dm:/, '');
    if (event.type === 'tool_progress' && event.status === 'starting') {
      const detailText = event.details ? ` (${event.details})` : '';
      await this.transport.sendText(chatId, `⚙️ *[${event.toolName}]* executando...${detailText}`);
    } else if (event.type === 'turn_completed') {
      if (this.transport.setPresence) {
        await this.transport.setPresence(chatId, 'paused').catch(() => {});
      }
      const chunks = splitWhatsAppMessage(event.summary);
      for (const chunk of chunks) {
        await this.transport.sendText(chatId, chunk);
      }
    } else if (event.type === 'turn_interrupted') {
      if (this.transport.setPresence) {
        await this.transport.setPresence(chatId, 'paused').catch(() => {});
      }
      await this.transport.sendText(chatId, `🛑 *Turno interrompido:* ${event.reason}`);
    } else if (event.type === 'presence_status') {
      if (this.transport.setPresence) {
        const presenceType = event.status === 'idle' ? 'paused' : 'composing';
        await this.transport.setPresence(chatId, presenceType).catch(() => {});
      }
    } else if (event.type === 'action_approval_request') {
      const text = `⚠️ *Aprovação Solicitada*\nFerramenta: \`${event.toolName}\`\n\n${event.fallbackText}\n_Responda 1 para Aprovar ou 2 para Rejeitar_`;
      await this.transport.sendText(chatId, text);
    } else if (event.type === 'media_attachment') {
      if (this.transport.sendMedia) {
        await this.transport.sendMedia(chatId, {
          filePath: event.filePath,
          mimeType: event.mimeType,
          caption: event.caption,
          fileName: path.basename(event.filePath)
        });
      } else {
        const captionSuffix = event.caption ? `\n${event.caption}` : '';
        await this.transport.sendText(chatId, `📎 [Arquivo]: ${event.filePath}${captionSuffix}`);
      }
    }
  }
}

