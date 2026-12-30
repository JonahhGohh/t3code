import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, KanbanItemId } from "@t3tools/contracts/baseSchemas";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { SquareKanbanIcon, TagsIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useKanbanEnvironmentIds } from "../../state/kanban";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { KanbanCategoriesSheet } from "./KanbanCategoriesSheet";
import { KanbanItemDetail } from "./KanbanItemDetail";
import { KanbanAddHint, KanbanList } from "./KanbanList";

export interface KanbanSearch {
  readonly env?: string | undefined;
  readonly item?: string | undefined;
}

export function KanbanPage() {
  const search = useSearch({ from: "/_chat/kanban" });
  const navigate = useNavigate();
  const gt = useGT();
  const kanbanIds = useKanbanEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const offered = environments.filter(({ environmentId }) => kanbanIds.includes(environmentId));
  // An environment the address names is kept while it is away: its items mean nothing elsewhere.
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const environmentId =
    asked === null
      ? ((primaryEnvironmentId !== null && kanbanIds.includes(primaryEnvironmentId)
          ? primaryEnvironmentId
          : kanbanIds[0]) ?? null)
      : kanbanIds.includes(asked)
        ? asked
        : null;
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const label = (id: EnvironmentId | null) =>
    environments.find((environment) => environment.environmentId === id)?.label ?? id;
  return (
    <SidebarInset
      {...workspaceAreaProps("kanban", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
            <T context="page of queued agent work">Kanban</T>
          </h1>
          {offered.length > 1 ||
          (asked !== null && environmentId === null && offered.length > 0) ? (
            <Select
              value={environmentId ?? asked}
              onValueChange={(env) =>
                env !== null && void navigate({ to: "/kanban", search: { env } })
              }
            >
              <SelectTrigger
                size="sm"
                className="w-auto max-w-72"
                aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
              >
                <SelectValue>{label(environmentId ?? asked)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {offered.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {environmentId === null ? null : (
            <Button size="sm" variant="outline" onClick={() => setCategoriesOpen(true)}>
              <TagsIcon />
              <T context="types of work on the kanban">Categories</T>
            </Button>
          )}
        </WorkspacePageHeader>
        {environmentId === null ? (
          <KanbanEmpty
            title={
              asked === null
                ? gt`No connected environment has a kanban`
                : gt`${{ name: label(asked) }} is not connected`
            }
          >
            <T>The kanban shows when an environment with a current T3 Code version connects.</T>
          </KanbanEmpty>
        ) : (
          <KanbanBoardView
            key={environmentId}
            environmentId={environmentId}
            itemId={search.item === undefined ? null : KanbanItemId.make(search.item)}
            categoriesOpen={categoriesOpen}
            onCloseCategories={() => setCategoriesOpen(false)}
          />
        )}
      </div>
    </SidebarInset>
  );
}

function KanbanBoardView({
  environmentId,
  itemId,
  categoriesOpen,
  onCloseCategories,
}: {
  readonly environmentId: EnvironmentId;
  readonly itemId: KanbanItemId | null;
  readonly categoriesOpen: boolean;
  readonly onCloseCategories: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { data: board, error } = useEnvironmentQuery(
    serverEnvironment.kanbanLive({ environmentId, input: {} }),
  );
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const canOperate = useAtomValue(serverEnvironment.configureKanban.permissionAtom(environmentId));
  // The item to read first. It holds, so a newer one does not replace what the user reads.
  const [firstId, setFirstId] = useState<KanbanItemId | null>(null);
  const first =
    board === null
      ? undefined
      : (board.items.find(({ id }) => id === firstId) ??
        (["review", "in_progress", "todo"] as const)
          .map((state) => board.items.find((item) => item.state === state))
          .find((item) => item !== undefined));
  if (itemId === null && first !== undefined && first.id !== firstId) setFirstId(first.id);
  const selectedId = itemId ?? first?.id ?? null;
  const select = (item: KanbanItemId | null) =>
    void navigate({
      to: "/kanban",
      search: { env: environmentId, ...(item === null ? {} : { item }) },
      replace: true,
    });
  if (board === null) {
    return (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        {error ?? <T>Loading the kanban…</T>}
      </p>
    );
  }
  return (
    <div className="flex min-h-0 flex-1">
      <div
        className={cn(
          "flex w-full shrink-0 flex-col md:w-80 md:border-r lg:w-96",
          itemId !== null && "max-md:hidden",
        )}
      >
        <KanbanList
          environmentId={environmentId}
          board={board}
          projects={new Map(projects.map((project) => [project.id, project]))}
          selectedId={selectedId}
          canOperate={canOperate}
          onSelect={select}
        />
      </div>
      <main
        className={cn(
          "scrollbar-gutter-both flex min-w-0 flex-1 flex-col overflow-y-auto",
          itemId === null && "max-md:hidden",
        )}
      >
        {selectedId === null ? (
          <KanbanEmpty title={gt`No open items`}>
            <KanbanAddHint />
          </KanbanEmpty>
        ) : (
          <KanbanItemDetail
            key={selectedId}
            environmentId={environmentId}
            itemId={selectedId}
            categories={board.categories}
            projects={projects}
            canOperate={canOperate}
            onBack={() => select(null)}
            onDone={(done) =>
              // The next one to review, so a morning review needs no return to the list.
              select(
                board.items.find((item) => item.state === "review" && item.id !== done)?.id ?? null,
              )
            }
          />
        )}
      </main>
      <KanbanCategoriesSheet
        environmentId={environmentId}
        categories={board.categories}
        canOperate={canOperate}
        open={categoriesOpen}
        onClose={onCloseCategories}
      />
    </div>
  );
}

function KanbanEmpty({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SquareKanbanIcon />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{children}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}
