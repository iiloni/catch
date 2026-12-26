import { expect, it } from 'vitest';
import { syncedTables } from './replicaIdentity';

it('takes the tables from the shapes and from what their filter reads', () => {
  const shapes = { one: { table: 'notes' }, two: { table: 'tags' }, three: { table: 'notes' } };
  expect(syncedTables(shapes, 'user_id = $1')).toEqual(['notes', 'tags']);
  expect(
    syncedTables(
      shapes,
      'group_id IN (SELECT group_id FROM members JOIN groups USING (group_id) WHERE user_id = $1)',
    ),
  ).toEqual(['groups', 'members', 'notes', 'tags']);
});
