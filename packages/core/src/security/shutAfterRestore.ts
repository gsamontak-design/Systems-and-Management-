import type { Db } from '../db/database.js';

/**
 * After a backup is put back: whatever was open or let in when it was made may have been
 * closed or cut off since, so nothing from outside gets in until the owner opens it again.
 */
export function shutAfterRestore(db: Db, at: string): void {
  db.transaction(() => {
    db.prepare('UPDATE outside_doors SET open = 0').run();
    db.prepare(
      `UPDATE phones SET cut_off_at = ?, cut_off_why = 'A backup was put back', push = NULL
       WHERE cut_off_at IS NULL`,
    ).run(at);
    // Who may ask by text or in Slack: each confirms it again.
    db.prepare('DELETE FROM reach_people').run();
    db.prepare('DELETE FROM reach_codes').run();
    db.prepare("DELETE FROM workspace_meta WHERE key LIKE 'phone:%'").run();
    db.prepare('UPDATE outside_ai_apps SET cut_off_at = ? WHERE cut_off_at IS NULL').run(at);
    db.prepare(
      `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL
         AND id IN (SELECT session_id FROM outside_sessions)`,
    ).run(at);
  })();
}
