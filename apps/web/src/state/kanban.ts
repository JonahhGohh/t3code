import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

/** The connected environments whose server has a kanban. */
export function useKanbanEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(environmentSummaries.kanbanEnvironmentIdsAtom);
}

const kanbanReviewCountAtom = Atom.make((get) => {
  let count = 0;
  for (const environmentId of get(environmentSummaries.kanbanEnvironmentIdsAtom)) {
    const board = Option.getOrNull(
      AsyncResult.value(get(serverEnvironment.kanbanLive({ environmentId, input: {} }))),
    );
    count += board?.items.filter((item) => item.state === "review").length ?? 0;
  }
  return count;
}).pipe(Atom.withLabel("web-kanban-review-count"));

/** Items that wait for the user in Review, on every connected environment. */
export function useKanbanReviewCount(): number {
  return useAtomValue(kanbanReviewCountAtom);
}
