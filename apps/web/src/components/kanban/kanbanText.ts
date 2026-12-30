import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  KanbanError,
  type KanbanHistoryEntry,
  type KanbanItemStatus,
} from "@t3tools/contracts/kanban";
import { msg, type Msg } from "gt-react";
import * as Schema from "effect/Schema";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CirclePauseIcon,
  CircleStopIcon,
  LoaderCircleIcon,
  ShieldQuestionIcon,
  type LucideIcon,
} from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";

export const KANBAN_STATUSES: Record<
  KanbanItemStatus,
  {
    readonly label: string | Msg;
    readonly variant: "success" | "info" | "warning" | "error" | "secondary";
    readonly icon: LucideIcon;
  }
> = {
  working: {
    label: msg({ context: "state of a kanban item's agent" })`Working`,
    variant: "secondary",
    icon: LoaderCircleIcon,
  },
  usage_limit: {
    label: msg("Waits for the usage limit"),
    variant: "warning",
    icon: CirclePauseIcon,
  },
  finished: {
    label: msg({ context: "state of a kanban item's agent" })`Finished`,
    variant: "success",
    icon: CircleCheckIcon,
  },
  question: { label: msg("Has a question"), variant: "info", icon: CircleHelpIcon },
  approval: { label: msg("Needs approval"), variant: "warning", icon: ShieldQuestionIcon },
  failed: {
    label: msg({ context: "state of a kanban item's agent" })`Failed`,
    variant: "error",
    icon: CircleAlertIcon,
  },
  stopped: {
    label: msg({ context: "state of a kanban item's agent" })`Stopped`,
    variant: "secondary",
    icon: CircleStopIcon,
  },
};

const HISTORY_EVENTS: Record<
  Exclude<KanbanHistoryEntry["event"], KanbanItemStatus>,
  string | Msg
> = {
  created: msg("Added to To do"),
  edited: msg({ context: "history of a kanban item" })`Edited`,
  started: msg({ context: "history of a kanban item" })`Started`,
  settled: msg({ context: "history of a kanban item" })`Settled`,
  reopened: msg("Back in Review after a new message"),
};

export const kanbanHistoryLabel = (
  event: KanbanHistoryEntry["event"],
  resolve: MessageResolver,
): string =>
  resolve(
    event in KANBAN_STATUSES
      ? KANBAN_STATUSES[event as KanbanItemStatus].label
      : HISTORY_EVENTS[event as keyof typeof HISTORY_EVENTS],
  );

const ERRORS: Record<KanbanError["reason"], string | Msg> = {
  item_not_found: msg("This kanban item no longer exists."),
  category_not_found: msg("This kanban category does not exist."),
  project_not_found: msg("This project does not exist."),
  base_ref_invalid: msg("The project cannot start work from this branch. Check the branch name."),
  already_started: msg("This kanban item already started, so it cannot change."),
  still_open: msg("Settle this kanban item before you delete it."),
  still_working: msg(
    "The agent of this kanban item still works. Stop it before you settle the item.",
  ),
  category_in_use: msg("Items in To do use this category. Move them to another category first."),
  last_category: msg("The kanban needs at least one category."),
  storage_failed: msg("Could not read or save the kanban."),
  settle_failed: msg("Could not settle the thread of this kanban item."),
};

const isKanbanError = Schema.is(KanbanError);

export const kanbanErrorText = (error: unknown, resolve: MessageResolver): string | undefined =>
  isKanbanError(error)
    ? resolve(ERRORS[error.reason])
    : (errorDisplayMessage(error, resolve) ?? undefined);
