import { z } from 'zod';

/**
 * What a write endpoint returns: the Postgres transaction id, so the client can wait for
 * Electric to stream the write back. Null when the write was already applied (a replay of a
 * create or delete that reached the server before), so there is nothing new to wait for.
 *
 * `appliedTxid` is there when the request found its change made already, as when the answer to an
 * earlier try was lost. It names a transaction that streams, and the row has the change from then
 * on. Servers up to v0.8.8 do not send it, and clients up to then ignore it.
 */
export const txidResponseSchema = z.object({
  txid: z.number().int().nullable(),
  appliedTxid: z.number().int().optional(),
});

export type TxidResponse = z.infer<typeof txidResponseSchema>;
