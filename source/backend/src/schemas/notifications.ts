/**
 * Notification schemas (zod). The event catalogue itself lives in
 * src/notifications/catalogue.json, shared with the Rust notification manager, which validates the
 * same events again before anything is stored.
 */
import { z } from "zod";

export const NotificationCategory = z.enum(["transaction", "receive", "schedule", "swap", "security", "price"]);
export const NotificationPriority = z.enum(["normal", "important"]);
export const NotificationProducer = z.enum(["rust", "node", "both"]);
export const ResourceType = z.enum(["transaction", "schedule", "occurrence", "authorization", "swap", "incoming_transfer", "price_alert"]);

export const EventSpec = z
  .object({
    category: NotificationCategory,
    priority: NotificationPriority,
    producer: NotificationProducer,
    title: z.string().min(1).max(120),
    message: z.string().min(1).max(500),
    params: z.array(z.string().regex(/^[a-z]+$/)).optional(),
    variants: z.record(z.string().regex(/^[a-z_]+$/), z.string().min(1).max(500)).optional(),
  })
  .strict();

export const Catalogue = z
  .object({
    version: z.literal(1),
    categories: z.array(NotificationCategory),
    priorities: z.array(NotificationPriority),
    producers: z.array(NotificationProducer),
    events: z.record(z.string().regex(/^[a-z0-9._]{3,64}$/), EventSpec),
  })
  .strict();
export type Catalogue = z.infer<typeof Catalogue>;

const EventId = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/);

/** One event as the Node bridge hands it to Rust (the `events` list on a reply). */
export const NotificationEventInput = z
  .object({
    type: z.string().regex(/^[a-z0-9._]{3,64}$/),
    eventId: EventId,
    params: z.record(z.string(), z.string().min(1).max(64)).optional(),
    variant: z.string().regex(/^[a-z_]+$/).optional(),
    networkId: z.string().regex(/^eip155:[1-9][0-9]*$/).optional(),
    walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
    resourceType: ResourceType.optional(),
    resourceId: EventId.optional(),
    metadata: z.record(z.string(), z.union([z.string().max(120), z.number(), z.boolean()])).optional(),
  })
  .strict();
export type NotificationEventInput = z.infer<typeof NotificationEventInput>;
