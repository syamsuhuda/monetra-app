import { z } from 'zod';

const WhatsAppTextMessageSchema = z.object({
  body: z.string(),
});

const WhatsAppMessageSchema = z.object({
  from: z.string(),
  id: z.string(),
  timestamp: z.string(),
  type: z.string(),
  text: WhatsAppTextMessageSchema.optional(),
});

const WhatsAppContactSchema = z.object({
  profile: z
    .object({
      name: z.string().optional(),
    })
    .optional(),
  wa_id: z.string(),
});

const WhatsAppChangeValueSchema = z.object({
  messaging_product: z.literal('whatsapp'),
  metadata: z
    .object({
      display_phone_number: z.string().optional(),
      phone_number_id: z.string().optional(),
    })
    .optional(),
  contacts: z.array(WhatsAppContactSchema).optional(),
  messages: z.array(WhatsAppMessageSchema).optional(),
  statuses: z.array(z.record(z.unknown())).optional(),
});

const WhatsAppEntrySchema = z.object({
  id: z.string(),
  changes: z.array(
    z.object({
      value: WhatsAppChangeValueSchema,
      field: z.string(),
    })
  ),
});

export const WhatsAppWebhookPayloadSchema = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(WhatsAppEntrySchema),
});

export type WhatsAppWebhookPayload = z.infer<typeof WhatsAppWebhookPayloadSchema>;

export type ExtractedWhatsAppMessage =
  | {
      kind: 'text';
      waMessageId: string;
      from: string;
      displayName: string | null;
      text: string;
      timestamp: string;
    }
  | {
      kind: 'unsupported';
      waMessageId: string;
      from: string;
      messageType: string;
      timestamp: string;
    };

export function extractInboundMessages(
  payload: WhatsAppWebhookPayload
): ExtractedWhatsAppMessage[] {
  const results: ExtractedWhatsAppMessage[] = [];

  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      if (change.field !== 'messages') continue;
      const { messages, contacts } = change.value;
      if (!messages || messages.length === 0) continue;

      const contactMap = new Map<string, string>();
      for (const contact of contacts ?? []) {
        if (contact.profile?.name) {
          contactMap.set(contact.wa_id, contact.profile.name);
        }
      }

      for (const msg of messages) {
        if (msg.type === 'text' && msg.text?.body !== undefined) {
          results.push({
            kind: 'text',
            waMessageId: msg.id,
            from: msg.from,
            displayName: contactMap.get(msg.from) ?? null,
            text: msg.text.body,
            timestamp: msg.timestamp,
          });
        } else {
          results.push({
            kind: 'unsupported',
            waMessageId: msg.id,
            from: msg.from,
            messageType: msg.type,
            timestamp: msg.timestamp,
          });
        }
      }
    }
  }

  return results;
}
