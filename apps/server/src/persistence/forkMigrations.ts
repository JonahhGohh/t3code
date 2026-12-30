import * as Migrator from "effect/sql/Migrator";

import createKanbanTables from "./ForkMigrations/1_Kanban.ts";

/**
 * Fork only. Upstream refuses a database whose main migration history has an id it does not know
 * or uses for another migration, so every fork feature records its migrations in this list.
 */
export const runForkMigrations = Migrator.make({})({
  loader: Migrator.fromRecord({ "1_Kanban": createKanbanTables }),
  table: "fork_migrations",
});
