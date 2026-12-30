import { T } from "gt-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Checkbox } from "../ui/checkbox";

/** One choice for this device: the threads of kanban items in its sidebar and notifications. */
export function SidebarKanbanFilter() {
  const shown = useClientSettings((settings) => settings.kanbanThreadsShown);
  return (
    <div className="shrink-0 border-t border-border/70 p-1">
      <label className="flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base hover:bg-accent sm:min-h-7 sm:text-sm">
        <Checkbox
          checked={shown}
          onCheckedChange={(checked) => void updateClientSettings({ kanbanThreadsShown: checked })}
        />
        <span>
          <T>Show kanban threads</T>
        </span>
      </label>
    </div>
  );
}
