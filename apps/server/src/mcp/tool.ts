import type { AppAccess } from '@catch/shared';
import type { z } from 'zod';
import type { McpGrant } from '../oauth/tokens';

export type Tool = {
  name: string;
  title: string;
  /** Written for the AI that picks the tool: when to use it, and what it gets. */
  description: string;
  /** What an app must be allowed to do to have the tool at all. `server.ts` sees to it. */
  access: AppAccess;
  input: z.ZodObject;
  output: z.ZodObject;
  run: (grant: McpGrant, input: never) => Promise<unknown>;
};

/** Checks that `run` takes what `input` lets through, and answers what `output` says. */
export const tool = <Input extends z.ZodObject, Output extends z.ZodObject>(
  definition: Omit<Tool, 'input' | 'output' | 'run'> & {
    input: Input;
    output: Output;
    run: (grant: McpGrant, input: z.output<Input>) => Promise<z.input<Output>>;
  },
): Tool => definition;

/** Something the app asked for that cannot be done, in words that tell the AI what to do instead. */
export class ToolError extends Error {}
