export function migrateLiveCompatibility(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS live_conversions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL UNIQUE,
    worker_pid INTEGER NOT NULL,
    heartbeat INTEGER NOT NULL,
    last_request INTEGER NOT NULL,
    grant_json TEXT
  )`);
}
