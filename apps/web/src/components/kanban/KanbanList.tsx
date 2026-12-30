import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, KanbanItemId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  KANBAN_MAX_LIMIT,
  type KanbanBoard,
  type KanbanItemSummary,
} from "@t3tools/contracts/kanban";
import { T, useGT, useMessages } from "gt-react";
import { GripVerticalIcon, PauseIcon, PlayIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { KANBAN_STATUSES } from "./kanbanText";
import { useKanbanAction } from "./useKanbanAction";

const SEARCH_DEBOUNCE_MS = 200;

interface ListProps {
  readonly environmentId: EnvironmentId;
  readonly board: KanbanBoard;
  readonly projects: ReadonlyMap<ProjectId, EnvironmentProject>;
  readonly selectedId: KanbanItemId | null;
  readonly canOperate: boolean;
  readonly onSelect: (itemId: KanbanItemId) => void;
}

/** Everything on the board, with what waits for the user first. */
export function KanbanList(props: ListProps) {
  const { board, selectedId, onSelect, projects } = props;
  const gt = useGT();
  const inState = (state: KanbanItemSummary["state"]) =>
    board.items.filter((item) => item.state === state);
  const review = inState("review");
  const running = inState("in_progress");
  const todo = inState("todo");
  const row = (item: KanbanItemSummary) => (
    <Row
      key={item.id}
      item={item}
      project={projects.get(item.projectId)}
      selected={item.id === selectedId}
      onSelect={onSelect}
    />
  );
  return (
    <>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        <Group
          title={gt({ context: "kanban items that wait for the user" })`Review`}
          count={review.length}
        >
          {review.length === 0 ? (
            <GroupNote>
              <T>Nothing waits for you.</T>
            </GroupNote>
          ) : (
            review.map(row)
          )}
        </Group>
        <Group
          title={gt({ context: "kanban items that an agent works on" })`In progress`}
          count={gt`${{ count: running.length }} of ${{ limit: board.limit }}`}
        >
          {running.map(row)}
        </Group>
        <Group
          title={gt({ context: "kanban items that did not start yet" })`To do`}
          count={todo.length}
        >
          <TodoRows {...props} items={todo} />
          <KanbanAddHint />
        </Group>
        <Group title={gt`Past items`} count={board.pastCount} startOpen={false}>
          <PastItems environmentId={props.environmentId}>{row}</PastItems>
        </Group>
      </div>
      <Controls {...props} running={running.length} waiting={todo.length} />
    </>
  );
}

export function KanbanAddHint() {
  return (
    <GroupNote>
      <T>To add an item, tell the agent in any thread: “Add this to the kanban.”</T>
    </GroupNote>
  );
}

function GroupNote({ children }: { readonly children: ReactNode }) {
  return <p className="px-2 py-1.5 text-xs text-muted-foreground">{children}</p>;
}

function Group({
  title,
  count,
  startOpen = true,
  children,
}: {
  readonly title: string;
  readonly count: number | string;
  readonly startOpen?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen);
  return (
    <section aria-label={title}>
      <CollapsibleSectionHeader
        expanded={open}
        accessory={<span className="tabular-nums">{count}</span>}
        onClick={() => setOpen(!open)}
      >
        {title}
      </CollapsibleSectionHeader>
      {open ? children : null}
    </section>
  );
}

function Row({
  item,
  project,
  selected,
  onSelect,
}: {
  readonly item: KanbanItemSummary;
  readonly project: EnvironmentProject | undefined;
  readonly selected: boolean;
  readonly onSelect: (itemId: KanbanItemId) => void;
}) {
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const at = item.settledAt ?? item.finishedAt ?? item.startedAt;
  // In progress and Finished are what their sections already say.
  const status =
    item.status === null ||
    item.status === "finished" ||
    (item.state === "in_progress" && item.status === "working")
      ? null
      : KANBAN_STATUSES[item.status];
  return (
    <button
      type="button"
      aria-current={selected}
      className={cn(
        "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg px-2 py-2 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "bg-accent",
      )}
      onClick={() => onSelect(item.id)}
    >
      <span className="flex w-full items-baseline gap-2">
        <span dir={textDirection(item.title)} className="min-w-0 flex-1 truncate text-sm">
          {item.title}
        </span>
        {at === null ? null : (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatDayAwareTimestamp(at, timestampFormat, undefined, undefined, messages)}
          </span>
        )}
      </span>
      <span className="flex w-full flex-wrap items-center gap-1">
        {status === null ? null : (
          <Badge variant={status.variant}>
            <status.icon />
            {messages(status.label)}
          </Badge>
        )}
        <Badge variant="secondary" className="max-w-full">
          <bdi className="truncate">{item.categoryName}</bdi>
        </Badge>
        {project === undefined ? null : (
          <Badge variant="outline" className="max-w-full">
            <ProjectFavicon project={project} className="size-3" />
            <bdi className="truncate">{project.title}</bdi>
          </Badge>
        )}
      </span>
    </button>
  );
}

function TodoRows({
  environmentId,
  items,
  projects,
  selectedId,
  canOperate,
  onSelect,
}: ListProps & { readonly items: ReadonlyArray<KanbanItemSummary> }) {
  const gt = useGT();
  const move = useKanbanAction(serverEnvironment.moveKanbanItem);
  const saved = items.map((item) => item.id);
  const [pending, setPending] = useState<ReadonlyArray<KanbanItemId> | null>(null);
  // The new order shows at once. It goes when the server has it, or when the items changed.
  const holds =
    pending !== null &&
    pending.length === saved.length &&
    pending.every((id) => saved.includes(id)) &&
    pending.some((id, index) => id !== saved[index]);
  if (pending !== null && !holds) setPending(null);
  const order = holds ? pending : saved;
  const byId = new Map(items.map((item) => [item.id, item]));
  const titleOf = (id: UniqueIdentifier) => byId.get(id as KanbanItemId)?.title ?? "";
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over === null || active.id === over.id) return;
    const itemId = active.id as KanbanItemId;
    const next = arrayMove(
      [...order],
      order.indexOf(itemId),
      order.indexOf(over.id as KanbanItemId),
    );
    setPending(next);
    void move({
      environmentId,
      input: { itemId, beforeItemId: next[next.indexOf(itemId) + 1] ?? null },
    }).then((moved) => {
      if (!moved) setPending(null);
    });
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      accessibility={{
        screenReaderInstructions: {
          draggable: gt`Press Space to pick up the item, the arrow keys to move it, and Space again to drop it.`,
        },
        announcements: {
          onDragStart: ({ active }) => gt`Picked up ${{ title: titleOf(active.id) }}.`,
          onDragOver: ({ over }) =>
            over === null
              ? undefined
              : gt`Position ${{ position: order.indexOf(over.id as KanbanItemId) + 1 }}`,
          onDragEnd: ({ active }) => gt`Dropped ${{ title: titleOf(active.id) }}.`,
          onDragCancel: ({ active }) => gt`Put ${{ title: titleOf(active.id) }} back.`,
        },
      }}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={[...order]} strategy={verticalListSortingStrategy}>
        <ol>
          {order.flatMap((id, index) => {
            const item = byId.get(id);
            return item === undefined
              ? []
              : [
                  <TodoRow
                    key={id}
                    item={item}
                    position={index + 1}
                    canMove={canOperate && order.length > 1}
                  >
                    <Row
                      item={item}
                      project={projects.get(item.projectId)}
                      selected={id === selectedId}
                      onSelect={onSelect}
                    />
                  </TodoRow>,
                ];
          })}
        </ol>
      </SortableContext>
    </DndContext>
  );
}

function TodoRow({
  item,
  position,
  canMove,
  children,
}: {
  readonly item: KanbanItemSummary;
  readonly position: number;
  readonly canMove: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.id, disabled: !canMove });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex items-center",
        isDragging && "relative z-10 rounded-lg bg-background shadow-md",
      )}
    >
      <div className="min-w-0 flex-1">{children}</div>
      {canMove ? (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={gt`Reorder ${{ title: item.title }}, position ${{ position }}`}
          className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
        >
          <GripVerticalIcon className="size-3.5" />
        </button>
      ) : null}
    </li>
  );
}

function PastItems({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: (item: KanbanItemSummary) => ReactNode;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS, (value) => value === "");
  return (
    <div className="space-y-1">
      <div className="px-2 pt-1">
        <Input
          type="search"
          size="sm"
          aria-label={gt`Search past items`}
          placeholder={gt`Search past items`}
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      </div>
      <PastPage key={query} environmentId={environmentId} query={query} cursor={null}>
        {children}
      </PastPage>
    </div>
  );
}

/** One page of past items. It mounts the next page when the user asks for more. */
function PastPage({
  environmentId,
  query,
  cursor,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly cursor: string | null;
  readonly children: (item: KanbanItemSummary) => ReactNode;
}) {
  const [showsNext, setShowsNext] = useState(false);
  const page = useEnvironmentQuery(
    serverEnvironment.kanbanPast({
      environmentId,
      input: { ...(query === "" ? {} : { query }), ...(cursor === null ? {} : { cursor }) },
    }),
  );
  if (page.data === null) {
    return (
      <GroupNote>{page.error ?? <T context="past kanban items">Loading past items…</T>}</GroupNote>
    );
  }
  const { items, nextCursor } = page.data;
  if (items.length === 0 && cursor === null) {
    return (
      <GroupNote>
        {query === "" ? <T>Settled items show here.</T> : <T>No past item matches.</T>}
      </GroupNote>
    );
  }
  return (
    <>
      {items.map(children)}
      {nextCursor === null ? null : showsNext ? (
        <PastPage key={nextCursor} environmentId={environmentId} query={query} cursor={nextCursor}>
          {children}
        </PastPage>
      ) : (
        <Button size="sm" variant="ghost-muted" onClick={() => setShowsNext(true)}>
          <T>Show more</T>
        </Button>
      )}
    </>
  );
}

function Controls({
  environmentId,
  board,
  canOperate,
  running,
  waiting,
}: ListProps & { readonly running: number; readonly waiting: number }) {
  const gt = useGT();
  const configure = useKanbanAction(serverEnvironment.configureKanban);
  const { playing, limit } = board;
  // What the user types or steps to, until the server has it.
  const [draft, setDraft] = useState<{ readonly value: number | null } | null>(null);
  return (
    <footer className="space-y-3 border-t p-3">
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-sm" role="status">
          {playing
            ? gt({ context: "the kanban queue is on" })`Playing`
            : gt({ context: "the kanban queue is off" })`Paused`}
          {running === 0 ? null : (
            <Badge variant="info">{gt`${{ count: running }} in progress`}</Badge>
          )}
          <Badge variant="secondary">
            {gt({
              context: "how many kanban items start after the current ones",
            })`${{ count: waiting }} next`}
          </Badge>
        </div>
        <Button
          size="sm"
          variant={playing ? "outline" : "default"}
          disabled={!canOperate || (!playing && waiting === 0)}
          onClick={() => void configure({ environmentId, input: { playing: !playing } })}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
          {playing
            ? gt({ context: "button, stops the start of new kanban items" })`Pause`
            : gt({ context: "button, starts the kanban queue" })`Play`}
        </Button>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          <T>Agents at a time</T>
        </span>
        <NumberField
          size="sm"
          className="w-28"
          min={1}
          max={KANBAN_MAX_LIMIT}
          disabled={!canOperate}
          value={draft === null ? limit : draft.value}
          onValueChange={(value) => setDraft({ value })}
          onValueCommitted={(next) => {
            if (next === null || next === limit) return setDraft(null);
            void configure({ environmentId, input: { limit: next } }).then(() => setDraft(null));
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Fewer agents`} />
            <NumberFieldInput aria-label={gt`Agents at a time`} />
            <NumberFieldIncrement aria-label={gt`More agents`} />
          </NumberFieldGroup>
        </NumberField>
      </div>
    </footer>
  );
}
