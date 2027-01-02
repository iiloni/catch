import { z } from 'zod';

/**
 * Apps that someone lets into their account through MCP (ADR 0026). Server state that is fetched
 * by plain requests to `/api/connected-apps`, not a synced shape.
 */

/** What an app may do. `write` includes reading. */
export const appAccessSchema = z.enum(['read', 'write']);
export type AppAccess = z.infer<typeof appAccessSchema>;

export const connectedAppNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  // Control and formatting characters could make one name look like another. Two of them join
  // letters and emoji, and are fine beside something to see.
  .regex(/^(?:[\u200c\u200d]*[^\p{Cc}\p{Cf}])+[\u200c\u200d]*$/u, 'Use plain text');

/** An app that asks to be let in, for the page where its owner decides. */
export const appRequestSchema = z.object({
  /** What the app calls itself. Anyone can claim any name. */
  clientName: z.string(),
  /** The site that vouches for the app, or null for one that only registered itself. */
  clientDomain: z.string().nullable(),
  /** Where the answer goes. `localhost` is a program on the person's own computer. */
  redirectHost: z.string(),
  expiresAt: z.coerce.date(),
});
export type AppRequest = z.infer<typeof appRequestSchema>;

export const approveAppSchema = z.object({
  name: connectedAppNameSchema,
  access: appAccessSchema,
});
export type ApproveApp = z.infer<typeof approveAppSchema>;

/** Where to send the browser after an answer, which tells the app about it. */
export const appCallbackSchema = z.object({ callbackUrl: z.url({ protocol: /^https?$/ }) });
export type AppCallback = z.infer<typeof appCallbackSchema>;

export const connectedAppSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  clientName: z.string(),
  clientDomain: z.string().nullable(),
  access: appAccessSchema,
  createdAt: z.coerce.date(),
  /** To within a few minutes, or null for one that has not read anything yet. */
  lastUsedAt: z.coerce.date().nullable(),
  /** When it is signed out unless it is used before. */
  expiresAt: z.coerce.date(),
});
export type ConnectedApp = z.infer<typeof connectedAppSchema>;

export const connectedAppsSchema = z.object({
  /** The address to give an app, exactly as it is here. */
  serverUrl: z.url(),
  apps: z.array(connectedAppSchema),
});
export type ConnectedApps = z.infer<typeof connectedAppsSchema>;
