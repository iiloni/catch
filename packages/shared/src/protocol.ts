import { z } from 'zod';

/** Change only for incompatible API/sync contracts; see docs/decisions/0013-api-compatibility.md. */
export const API_PROTOCOL_VERSION = 6;
/** On a request, the protocol the client speaks. On an answer, the mark that Catch itself gave it. */
export const API_PROTOCOL_HEADER = 'X-Catch-Protocol';

export const protocolRangeSchema = z
  .object({ min: z.number().int().positive(), max: z.number().int().positive() })
  .refine(({ min, max }) => min <= max, 'Invalid protocol range');
export type ProtocolRange = z.infer<typeof protocolRangeSchema>;

/**
 * What else the answer with the range says: whether the server takes connected apps (ADR 0026).
 * A server from before them, or one with them turned off, leaves it out.
 */
export const serverFeaturesSchema = z.object({ mcp: z.boolean().default(false) });
export type ServerFeatures = z.infer<typeof serverFeaturesSchema>;

// Protocols 3 and 4 added reminders (ADR 0018) and shared notes (ADR 0021), and changed
// nothing a protocol 2 client uses. Protocol 5 adds explicit card preview choices;
// older requests retain their format and leave those choices alone. Protocol 6 adds
// history controls and restore routes (ADR 0022); older note writes remain supported.
export const SUPPORTED_API_PROTOCOLS: ProtocolRange = { min: 2, max: API_PROTOCOL_VERSION };

export type CompatibilityIssue = 'client-too-old' | 'server-too-old';
export function protocolCompatibility(
  version: number,
  range: ProtocolRange,
): CompatibilityIssue | null {
  if (version < range.min) return 'client-too-old';
  if (version > range.max) return 'server-too-old';
  return null;
}

export const protocolErrorSchema = z.object({
  code: z.literal('INCOMPATIBLE_PROTOCOL'),
  error: z.string(),
  protocol: protocolRangeSchema,
});
export type ProtocolError = z.infer<typeof protocolErrorSchema>;
