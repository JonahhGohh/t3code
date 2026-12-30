import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const createKanbanTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE kanban_board (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      playing INTEGER NOT NULL,
      item_limit INTEGER NOT NULL
    )
  `;
  yield* sql`INSERT INTO kanban_board (id, playing, item_limit) VALUES (1, 0, 2)`;

  yield* sql`
    CREATE TABLE kanban_categories (
      category_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      model_selection_json TEXT,
      runtime_mode TEXT
    )
  `;
  yield* sql`
    INSERT INTO kanban_categories (category_id, name, prompt)
    VALUES
      (
        'implement-feature',
        'Implement feature',
        ${"Implement the work below. Read the code and the docs of the area first. Test the behavior that can break, and run the checks of the project.\n\nEnd with a short summary: what changed, what you verified, and what you could not verify."}
      ),
      (
        'check-pr-readiness',
        'Check PR readiness',
        ${"Check if the pull request below is ready to merge. Read the full change, the review comments and the check results. Fix the problems that you find.\n\nEnd with a clear answer: ready or not ready. Then list what you fixed and what still blocks the merge."}
      )
  `;

  yield* sql`
    CREATE TABLE kanban_items (
      item_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      requirements TEXT NOT NULL,
      project_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      category_name TEXT,
      state TEXT NOT NULL,
      status TEXT,
      order_key INTEGER NOT NULL,
      base_ref TEXT,
      pull_request TEXT,
      model_selection_json TEXT,
      runtime_mode TEXT,
      runtime_mode_ceiling TEXT,
      source_thread_id TEXT,
      thread_id TEXT UNIQUE,
      start_json TEXT,
      last_run_id TEXT,
      limit_run_id TEXT,
      result TEXT,
      error TEXT,
      history_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      settled_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX kanban_items_open_idx ON kanban_items(state, order_key) WHERE settled_at IS NULL
  `;
  yield* sql`
    CREATE INDEX kanban_items_past_idx ON kanban_items(settled_at, item_id)
    WHERE settled_at IS NOT NULL
  `;
});

/**
 * Fork only. Upstream refuses a database whose main migration history has an id it does not know
 * or uses for another migration, so the kanban records its migrations in its own table.
 */
export const runKanbanMigrations = Migrator.make({})({
  loader: Migrator.fromRecord({ "1_Kanban": createKanbanTables }),
  table: "kanban_migrations",
});
