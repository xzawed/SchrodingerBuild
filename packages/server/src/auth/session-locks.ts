import type pg from 'pg';

// A revoking UPDATE cannot see a token a concurrent rotation or edit-session issue inserts after
// its snapshot, so those inserts and every revocation serialize on this lock. Lock order: the
// users row first (a revocation bumps users.session_epoch before taking this lock; an edit-session
// issue reads the row FOR SHARE), then this lock, then the refresh family. A rotation takes this
// lock without locking the users row.
export async function lockUserSessions(c: pg.PoolClient, userId: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('refresh-user:' || $1, 0))`, [userId]);
}
