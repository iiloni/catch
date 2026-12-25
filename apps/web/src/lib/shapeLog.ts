import { z } from 'zod';

const RESUME_KEY = 'electric:resume';

/** What Electric's collection keeps to go on from, which is saved with the rows. */
const resumeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('resume'),
    handle: z.string(),
    offset: z.string(),
    requiresTagState: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('reset') }),
]);

export function resumeState(metadata: readonly { key: string; value?: unknown }[] = []) {
  const state = metadata.find(({ key }) => key === RESUME_KEY);
  return resumeSchema.safeParse(state?.value).data;
}

/** Whether Electric's log offset `a` is past `b`. They look like `26800584_4` or `0_inf`. */
export function isPast(a: string, b: string) {
  const parts = (offset: string) => offset.split('_').map((n) => (n === 'inf' ? Infinity : +n));
  const [tx = 0, op = 0] = parts(a);
  const [otherTx = 0, otherOp = 0] = parts(b);
  return tx > otherTx || (tx === otherTx && op > otherOp);
}
