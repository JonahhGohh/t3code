import { type EnvironmentId, KanbanCategoryId } from "@t3tools/contracts/baseSchemas";
import type { KanbanCategory } from "@t3tools/contracts/kanban";
import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import {
  DraftTextarea,
  KanbanField,
  KanbanModelField,
  KanbanRuntimeModeField,
} from "./KanbanFields";
import { useKanbanAction } from "./useKanbanAction";

export function KanbanCategoriesSheet({
  environmentId,
  categories,
  canOperate,
  open,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly categories: ReadonlyArray<KanbanCategory>;
  readonly canOperate: boolean;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const save = useKanbanAction(serverEnvironment.saveKanbanCategory);
  const remove = useKanbanAction(serverEnvironment.deleteKanbanCategory);
  const [pickedId, setPickedId] = useState<KanbanCategoryId | null>(null);
  const [addedId, setAddedId] = useState<KanbanCategoryId | null>(null);
  const picked = categories.find(({ id }) => id === pickedId) ?? categories[0];
  const add = async () => {
    const id = KanbanCategoryId.make(randomUUID());
    const added = await save({
      environmentId,
      input: { id, name: gt`New category`, prompt: "", modelSelection: null, runtimeMode: null },
    });
    if (!added) return;
    setPickedId(id);
    setAddedId(id);
  };
  const confirmDelete = async ({ id, name }: KanbanCategory) => {
    const confirmed = await requestConfirmDialog(gt`Delete the category “${{ name }}”?`, {
      variant: "destructive",
    });
    if (confirmed === true) await remove({ environmentId, input: { categoryId: id } });
  };
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetPopup className="max-w-xl">
        <SheetHeader>
          <SheetTitle>
            <T context="types of work on the kanban">Categories</T>
          </SheetTitle>
          <SheetDescription>
            <T>
              A category is a type of work. The agent gets its prompt first, then the requirements
              of the item.
            </T>
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
          <div className="space-y-5 text-sm">
            <div className="flex items-center gap-1.5">
              <Select
                value={picked?.id ?? null}
                onValueChange={(next) => {
                  setPickedId(next);
                  setAddedId(null);
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="min-w-0 flex-1"
                  aria-label={gt({ context: "type of work of a kanban item" })`Category`}
                >
                  <SelectValue>{picked?.name}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {categories.map(({ id, name }) => (
                    <SelectItem key={id} value={id}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button size="sm" variant="outline" disabled={!canOperate} onClick={() => void add()}>
                <PlusIcon />
                <T context="button, adds a kanban category">Add</T>
              </Button>
            </div>
            {picked === undefined ? null : (
              <CategoryFields
                key={picked.id}
                environmentId={environmentId}
                category={picked}
                startWithName={picked.id === addedId}
                disabled={!canOperate}
                canDelete={categories.length > 1}
                onSave={(input) => void save({ environmentId, input })}
                onDelete={() => void confirmDelete(picked)}
              />
            )}
          </div>
        </div>
      </SheetPopup>
    </Sheet>
  );
}

const selectText = (input: HTMLInputElement | null) => input?.select();

function CategoryFields({
  environmentId,
  category,
  startWithName,
  disabled,
  canDelete,
  onSave,
  onDelete,
}: {
  readonly environmentId: EnvironmentId;
  readonly category: KanbanCategory;
  /** Puts the cursor on the name of a category the user just added. */
  readonly startWithName: boolean;
  readonly disabled: boolean;
  readonly canDelete: boolean;
  readonly onSave: (next: KanbanCategory) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const update = (patch: Partial<KanbanCategory>) => onSave({ ...category, ...patch });
  return (
    <div className="space-y-4">
      <KanbanField label={gt`Name`} htmlFor="kanban-category-name">
        <DraftInput
          id="kanban-category-name"
          ref={startWithName ? selectText : undefined}
          maxLength={200}
          disabled={disabled}
          value={category.name}
          onCommit={(next) => {
            if (next.trim() !== "") update({ name: next.trim() });
          }}
        />
      </KanbanField>
      <KanbanField label={gt`Prompt`} htmlFor="kanban-category-prompt">
        <DraftTextarea
          id="kanban-category-prompt"
          rows={10}
          disabled={disabled}
          value={category.prompt}
          onCommit={(prompt) => update({ prompt })}
        />
      </KanbanField>
      <KanbanField label={gt`Model`}>
        <KanbanModelField
          environmentId={environmentId}
          project={null}
          value={category.modelSelection}
          disabled={disabled}
          onChange={(modelSelection) => update({ modelSelection })}
        />
      </KanbanField>
      <KanbanField label={gt`Permissions`} htmlFor="kanban-category-permissions">
        <KanbanRuntimeModeField
          id="kanban-category-permissions"
          environmentId={environmentId}
          value={category.runtimeMode}
          disabled={disabled}
          onChange={(runtimeMode) => update({ runtimeMode })}
        />
        <p className="text-xs text-muted-foreground">
          <T>An item never gets more access than the thread that added it, unless you edit it.</T>
        </p>
      </KanbanField>
      <Button size="sm" variant="outline" disabled={disabled || !canDelete} onClick={onDelete}>
        <Trash2Icon />
        <T>Delete category</T>
      </Button>
    </div>
  );
}
