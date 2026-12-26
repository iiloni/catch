import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { backUpBeforeUpdate, finishUpdate } from '../backups/beforeUpdate';
import { backupConfig } from '../backups/config';
import { BackupError } from '../backups/errors';
import { env } from '../env';
import { db, sql } from './client';
import { migrationsFolder } from './migrations';
import { setReplicaIdentities } from './replicaIdentity';

if (env.UPDATE_BACKUPS) {
  try {
    const name = await backUpBeforeUpdate(backupConfig, env.UPDATE_BACKUPS_KEPT);
    if (name) console.log(`Backed up the database before updating: ${name}`);
  } catch (error) {
    // A migration cannot be undone, so it does not run without the backup that could.
    console.error(
      'Could not back up the database before updating. Fix this, or set UPDATE_BACKUPS=false ' +
        'to update without a backup.',
    );
    console.error(error instanceof BackupError ? error.message : error);
    await sql.end();
    process.exit(1);
  }
}

await migrate(db, { migrationsFolder });
await setReplicaIdentities(sql);
// Also with the backups turned off: a later update must not take an older backup for its own.
await finishUpdate(backupConfig);
await sql.end();
console.log('Migrations applied');
