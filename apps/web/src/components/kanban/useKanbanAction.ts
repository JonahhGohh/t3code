import {
  type AtomCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";

import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { kanbanErrorText } from "./kanbanText";

/** Runs a kanban command, tells the user when it fails, and returns whether it worked. */
export function useKanbanAction<W, A, E>(command: AtomCommand<W, A, E>) {
  const run = useAtomCommand(command, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  return async (value: W): Promise<boolean> => {
    const result = await run(value);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not change the kanban`,
          description: kanbanErrorText(squashAtomCommandFailure(result), messages),
        }),
      );
    }
    return false;
  };
}
