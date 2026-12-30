import * as Schema from "effect/Schema";

import {
  GitRefName,
  IsoDateTime,
  KanbanCategoryId,
  KanbanItemId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const KANBAN_MAX_LIMIT = 20;
const KANBAN_TITLE_MAX_LENGTH = 200;
const KANBAN_TEXT_MAX_LENGTH = 100_000;

const KanbanTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(KANBAN_TITLE_MAX_LENGTH));
export const KanbanRequirements = TrimmedNonEmptyString.check(
  Schema.isMaxLength(KANBAN_TEXT_MAX_LENGTH),
);
const KanbanLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(KANBAN_MAX_LIMIT));

export const KanbanItemState = Schema.Literals(["todo", "in_progress", "review"]);
export type KanbanItemState = typeof KanbanItemState.Type;

/** What the item's agent does now, or how it stopped. An item in To do has none. */
export const KanbanItemStatus = Schema.Literals([
  "working",
  "usage_limit",
  "finished",
  "question",
  "approval",
  "failed",
  "stopped",
]);
export type KanbanItemStatus = typeof KanbanItemStatus.Type;

export const KanbanCategory = Schema.Struct({
  id: KanbanCategoryId,
  name: KanbanTitle,
  prompt: Schema.String.check(Schema.isMaxLength(KANBAN_TEXT_MAX_LENGTH)),
  /** Null follows the project's default for new threads. */
  modelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: Schema.NullOr(RuntimeMode),
});
export type KanbanCategory = typeof KanbanCategory.Type;

export const KanbanItemSummary = Schema.Struct({
  id: KanbanItemId,
  title: KanbanTitle,
  projectId: ProjectId,
  categoryId: KanbanCategoryId,
  /** The name when the item started, so a later rename or deletion leaves past items as they ran. */
  categoryName: Schema.String,
  state: KanbanItemState,
  status: Schema.NullOr(KanbanItemStatus),
  threadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  /** Grows with every write, so a client knows when to read the item again. */
  revision: NonNegativeInt,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  /** Set on a past item: its thread is settled, archived or deleted. */
  settledAt: Schema.NullOr(IsoDateTime),
});
export type KanbanItemSummary = typeof KanbanItemSummary.Type;

export const KanbanHistoryEntry = Schema.Struct({
  at: IsoDateTime,
  event: Schema.Union([
    Schema.Literals(["created", "edited", "started", "settled", "reopened"]),
    KanbanItemStatus,
  ]),
});
export type KanbanHistoryEntry = typeof KanbanHistoryEntry.Type;

/** Exactly what the agent got when the item started. */
export const KanbanStart = Schema.Struct({
  prompt: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
});
export type KanbanStart = typeof KanbanStart.Type;

export const KanbanItem = Schema.Struct({
  ...KanbanItemSummary.fields,
  requirements: KanbanRequirements,
  baseRef: Schema.NullOr(GitRefName),
  pullRequest: Schema.NullOr(TrimmedNonEmptyString),
  modelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: Schema.NullOr(RuntimeMode),
  sourceThreadId: Schema.NullOr(ThreadId),
  start: Schema.NullOr(KanbanStart),
  /** The agent's last reply. */
  result: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  history: Schema.Array(KanbanHistoryEntry),
});
export type KanbanItem = typeof KanbanItem.Type;

export const KanbanBoard = Schema.Struct({
  playing: Schema.Boolean,
  limit: KanbanLimit,
  /** To do in queue order, then In progress and Review with the newest first. Never past items. */
  items: Schema.Array(KanbanItemSummary),
  categories: Schema.Array(KanbanCategory),
  pastCount: NonNegativeInt,
  /** Changes with every write to a past item, so a client knows when to list them again. */
  pastRevision: NonNegativeInt,
});
export type KanbanBoard = typeof KanbanBoard.Type;

export const KanbanSubscribeInput = Schema.Struct({});
export const KanbanItemInput = Schema.Struct({ itemId: KanbanItemId });
export type KanbanItemInput = typeof KanbanItemInput.Type;

export const KanbanConfigureInput = Schema.Struct({
  playing: Schema.optional(Schema.Boolean),
  limit: Schema.optional(KanbanLimit),
});
export type KanbanConfigureInput = typeof KanbanConfigureInput.Type;

export const KanbanUpdateItemInput = Schema.Struct({
  itemId: KanbanItemId,
  title: Schema.optional(KanbanTitle),
  requirements: Schema.optional(KanbanRequirements),
  categoryId: Schema.optional(KanbanCategoryId),
  projectId: Schema.optional(ProjectId),
  baseRef: Schema.optional(Schema.NullOr(GitRefName)),
  pullRequest: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: Schema.optional(Schema.NullOr(RuntimeMode)),
});
export type KanbanUpdateItemInput = typeof KanbanUpdateItemInput.Type;

export const KanbanMoveItemInput = Schema.Struct({
  itemId: KanbanItemId,
  /** Null moves the item to the end of To do. */
  beforeItemId: Schema.NullOr(KanbanItemId),
});
export type KanbanMoveItemInput = typeof KanbanMoveItemInput.Type;

export const KanbanDeleteCategoryInput = Schema.Struct({ categoryId: KanbanCategoryId });
export type KanbanDeleteCategoryInput = typeof KanbanDeleteCategoryInput.Type;

export const KanbanListPastInput = Schema.Struct({
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  /** `nextCursor` of the page before. */
  cursor: Schema.optional(TrimmedNonEmptyString),
});
export type KanbanListPastInput = typeof KanbanListPastInput.Type;

export const KanbanListPastResult = Schema.Struct({
  items: Schema.Array(KanbanItemSummary),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type KanbanListPastResult = typeof KanbanListPastResult.Type;

export const KanbanMutationResult = Schema.Struct({});

export class KanbanError extends Schema.TaggedError<KanbanError>()("KanbanError", {
  reason: Schema.Literals([
    "item_not_found",
    "category_not_found",
    "project_not_found",
    "base_ref_invalid",
    "already_started",
    "still_open",
    "still_working",
    "category_in_use",
    "last_category",
    "storage_failed",
    "settle_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "item_not_found":
        return "This kanban item no longer exists.";
      case "category_not_found":
        return "This kanban category does not exist.";
      case "project_not_found":
        return "This project does not exist.";
      case "base_ref_invalid":
        return "The project cannot start work from this branch. Check the branch name.";
      case "already_started":
        return "This kanban item already started, so it cannot change.";
      case "still_open":
        return "Settle this kanban item before you delete it.";
      case "still_working":
        return "The agent of this kanban item still works. Stop it before you settle the item.";
      case "category_in_use":
        return "Items in To do use this category. Move them to another category first.";
      case "last_category":
        return "The kanban needs at least one category.";
      case "storage_failed":
        return "Could not read or save the kanban.";
      case "settle_failed":
        return "Could not settle the thread of this kanban item.";
    }
  }
}
