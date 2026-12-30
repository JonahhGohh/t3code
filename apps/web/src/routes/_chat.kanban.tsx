import { createFileRoute } from "@tanstack/react-router";

import { KanbanPage, type KanbanSearch } from "../components/kanban/KanbanPage";

const readParam = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : undefined;

export const Route = createFileRoute("/_chat/kanban")({
  validateSearch: (raw: Record<string, unknown>): KanbanSearch => ({
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: readParam(raw.env),
    item: readParam(raw.item),
  }),
  component: KanbanPage,
});
