-- Threads a member has saved for later in their rooms, for the sidebar's Later row count pill
-- and the /later view (scope "workspace" in src/migrations.ts).
CREATE TABLE IF NOT EXISTS saved_threads (
  user_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  PRIMARY KEY (user_id, room_id, thread_id)
);

-- Covers SAVED_THREADS, SAVED_THREADS_AFTER, and SAVED_THREAD_COUNT (zero-sort covering index scan).
CREATE INDEX IF NOT EXISTS index_saved_threads_on_user_id_and_saved_at
  ON saved_threads (user_id, saved_at DESC, thread_id DESC, room_id);

-- Covers FORGET_SAVED_THREAD on parent message deletion.
CREATE INDEX IF NOT EXISTS index_saved_threads_on_room_id_and_thread_id
  ON saved_threads (room_id, thread_id);

-- Covers SAVED_THREAD_USERS and PRUNE_ROOM_SAVED_THREADS without TEMP B-TREE.
CREATE INDEX IF NOT EXISTS index_saved_threads_on_room_id_and_user_id
  ON saved_threads (room_id, user_id);
