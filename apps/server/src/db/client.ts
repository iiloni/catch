import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../env';
import * as schema from './schema';
import { nudgeWalAfterCommits } from './walNudge';

// Nothing here reads or sends an array, and a connection that is cut off while it asks for their
// types throws where nobody catches it, which would stop the server.
export const sql = postgres(env.DATABASE_URL, { fetch_types: false });
nudgeWalAfterCommits(sql);

export const db = drizzle(sql, { schema, casing: 'snake_case' });

export type Db = typeof db;
