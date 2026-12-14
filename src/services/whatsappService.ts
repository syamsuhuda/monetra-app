import type { Env } from '../types/env';

export {
  formatBalanceReply,
  formatHelpReply,
  formatParseErrorReply,
  formatReconcileReply,
  formatRecordReply,
  formatSummaryReply,
  formatTransferReply,
  formatUndoReply,
  formatUnsupportedMessageReply,
  formatWalletNotFoundReply,
} from '../lib/replyFormatter';

export class WhatsAppService {
  private readonly apiVersion: string;
  private readonly phoneNumberId: string;
  private readonly accessToken: string;

  constructor(
    env: Pick<
      Env,
      'META_GRAPH_API_VERSION' | 'META_PHONE_NUMBER_ID' | 'META_WHATSAPP_TOKEN'
    >
  ) {
    this.apiVersion = env.META_GRAPH_API_VERSION || 'v21.0';
    this.phoneNumberId = env.META_PHONE_NUMBER_ID ?? '';
    this.accessToken = env.META_WHATSAPP_TOKEN ?? '';
  }

  async sendTextMessage(to: string, body: string): Promise<void> {
    if (!this.phoneNumberId || !this.accessToken) {
      throw new Error('WhatsApp credentials are not configured');
    }

    const url = `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: {
          preview_url: false,
          body,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      throw new Error(`Meta Cloud API HTTP ${response.status}`);
    }
  }
}
