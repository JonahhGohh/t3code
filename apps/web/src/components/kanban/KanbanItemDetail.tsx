import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, KanbanItemId } from "@t3tools/contracts/baseSchemas";
import type { KanbanCategory, KanbanItem, KanbanUpdateItemInput } from "@t3tools/contracts/kanban";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  CircleCheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  DraftTextarea,
  KanbanField,
  KanbanModelField,
  KanbanModelName,
  KanbanRuntimeModeField,
} from "./KanbanFields";
import { KANBAN_STATUSES, kanbanHistoryLabel } from "./kanbanText";
import { useKanbanAction } from "./useKanbanAction";

interface DetailProps {
  readonly environmentId: EnvironmentId;
  readonly categories: ReadonlyArray<KanbanCategory>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly canOperate: boolean;
  /** The item left the place where the user read it: settled or deleted. */
  readonly onDone: (itemId: KanbanItemId) => void;
}

export function KanbanItemDetail({
  itemId,
  onBack,
  ...props
}: DetailProps & { readonly itemId: KanbanItemId; readonly onBack: () => void }) {
  const query = useEnvironmentQuery(
    serverEnvironment.kanbanItem({ environmentId: props.environmentId, input: { itemId } }),
  );
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-4 pt-6 pb-16 sm:px-6">
      <div className="md:hidden">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon />
          <T context="button, back to the list of kanban items">All items</T>
        </Button>
      </div>
      {query.data === null ? (
        <p className="text-sm text-muted-foreground" role="status">
          {query.error ?? <T>Loading the item…</T>}
        </p>
      ) : (
        <Item {...props} item={query.data} />
      )}
    </div>
  );
}

function Item({ item, ...props }: DetailProps & { readonly item: KanbanItem }) {
  const editable = item.state === "todo" && props.canOperate;
  const project = props.projects.find(({ id }) => id === item.projectId) ?? null;
  return (
    <>
      {editable ? null : (
        <div className="space-y-1">
          {project === null ? null : (
            <p dir="auto" className="truncate text-xs text-muted-foreground">
              {project.title}
            </p>
          )}
          <h2 dir={textDirection(item.title)} className="text-xl font-semibold text-balance">
            {item.title}
          </h2>
        </div>
      )}
      <Outcome item={item} environmentId={props.environmentId} />
      {editable ? <EditableItem {...props} item={item} project={project} /> : null}
      <Actions {...props} item={item} />
      {editable ? null : <StartedItem item={item} environmentId={props.environmentId} />}
      <History item={item} />
    </>
  );
}

function Outcome({
  item,
  environmentId,
}: {
  readonly item: KanbanItem;
  readonly environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const thread = useThreadShell(
    item.threadId === null ? null : { environmentId, threadId: item.threadId },
  );
  if (item.status === null) return null;
  const linked = visibleThreadPullRequests(thread?.pullRequests ?? []);
  // As in the thread: the branch's pull request shows until one is linked.
  const pullRequests =
    linked.length > 0 ? linked : thread?.branchPullRequest ? [thread.branchPullRequest] : [];
  const { label, variant, icon: Icon } = KANBAN_STATUSES[item.status];
  const at = item.finishedAt ?? item.startedAt;
  const took =
    item.finishedAt === null || item.startedAt === null
      ? null
      : formatDuration(Date.parse(item.finishedAt) - Date.parse(item.startedAt), messages);
  return (
    <section className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={variant}>
          <Icon />
          {messages(label)}
        </Badge>
        {at === null ? null : (
          <Badge variant="outline">
            <ClockIcon
              role="img"
              aria-label={item.finishedAt === null ? gt`Start time` : gt`End time`}
            />
            {formatDayAwareTimestamp(at, timestampFormat, undefined, undefined, messages)}
          </Badge>
        )}
        {took === null ? null : (
          <Badge variant="outline">
            <TimerIcon role="img" aria-label={gt`Duration`} />
            {took}
          </Badge>
        )}
      </div>
      {item.error === null ? null : (
        <p role="alert" dir={textDirection(item.error)} className="text-destructive-foreground">
          {item.error}
        </p>
      )}
      {item.result === null ? null : <ChatMarkdown text={item.result} cwd={undefined} />}
      {!thread?.branch && pullRequests.length === 0 ? null : (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {thread?.branch ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <GitBranchIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate font-mono">{thread.branch}</span>
            </span>
          ) : null}
          {pullRequests.map(({ url, repository, number }) => (
            <a
              key={url}
              href={url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 underline-offset-2 hover:text-foreground hover:underline"
            >
              <PullRequestGlyph.pullRequest aria-hidden className="size-3 shrink-0" />
              {`${repository.slice(repository.lastIndexOf("/") + 1)} #${number}`}
            </a>
          ))}
        </div>
      )}
    </section>
  );
}

function Actions({
  environmentId,
  item,
  canOperate,
  onDone,
}: DetailProps & { readonly item: KanbanItem }) {
  const gt = useGT();
  const navigate = useNavigate();
  const settle = useKanbanAction(serverEnvironment.settleKanbanItem);
  const remove = useKanbanAction(serverEnvironment.deleteKanbanItem);
  const { threadId } = item;
  const canSettle = item.state === "review" && item.settledAt === null;
  const canDelete = item.state === "todo" || item.settledAt !== null;
  const run = async (action: typeof settle) => {
    if (await action({ environmentId, input: { itemId: item.id } })) onDone(item.id);
  };
  const confirmDelete = async () => {
    const confirmed = await requestConfirmDialog(
      item.threadId === null
        ? gt`Delete “${{ title: item.title }}” from the kanban?`
        : gt`Delete “${{ title: item.title }}” from the kanban? Its thread stays.`,
      { variant: "destructive" },
    );
    if (confirmed === true) await run(remove);
  };
  if (threadId === null && !canSettle && !canDelete) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {threadId === null ? null : (
        <Button
          size="sm"
          onClick={() =>
            void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } })
          }
        >
          <ExternalLinkIcon />
          <T>Open thread</T>
        </Button>
      )}
      {canSettle ? (
        <Button
          size="sm"
          variant="outline"
          disabled={!canOperate || item.status === "working"}
          onClick={() => void run(settle)}
        >
          <CircleCheckIcon />
          <T context="button, moves a finished kanban item to the past items">Settle</T>
        </Button>
      ) : null}
      {canDelete ? (
        <Button
          size="sm"
          variant="outline"
          disabled={!canOperate}
          onClick={() => void confirmDelete()}
        >
          <Trash2Icon />
          <T context="button, deletes a kanban item">Delete</T>
        </Button>
      ) : null}
    </div>
  );
}

function EditableItem({
  environmentId,
  item,
  project,
  projects,
  categories,
}: DetailProps & { readonly item: KanbanItem; readonly project: EnvironmentProject | null }) {
  const gt = useGT();
  const save = useKanbanAction(serverEnvironment.updateKanbanItem);
  const update = (patch: Omit<KanbanUpdateItemInput, "itemId">) =>
    void save({ environmentId, input: { itemId: item.id, ...patch } });
  const updateText = (field: "title" | "requirements", next: string) => {
    const text = next.trim();
    if (text !== "") update({ [field]: text });
  };
  const category = categories.find(({ id }) => id === item.categoryId);
  return (
    <div className="space-y-4 text-sm">
      <KanbanField label={gt`Title`} htmlFor="kanban-item-title">
        <DraftInput
          id="kanban-item-title"
          maxLength={200}
          value={item.title}
          onCommit={(next) => updateText("title", next)}
        />
      </KanbanField>
      <KanbanField label={gt`Requirements`} htmlFor="kanban-item-requirements">
        <DraftTextarea
          id="kanban-item-requirements"
          rows={8}
          disabled={false}
          value={item.requirements}
          onCommit={(next) => updateText("requirements", next)}
        />
      </KanbanField>
      <div className="grid gap-4 sm:grid-cols-2">
        <KanbanField
          label={gt({ context: "type of work of a kanban item" })`Category`}
          htmlFor="kanban-item-category"
        >
          <Select
            value={item.categoryId}
            onValueChange={(categoryId) => categoryId !== null && update({ categoryId })}
          >
            <SelectTrigger id="kanban-item-category" size="sm">
              <SelectValue>{category?.name ?? item.categoryName}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {categories.map(({ id, name }) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </KanbanField>
        <KanbanField label={gt`Project`} htmlFor="kanban-item-project">
          <Select
            value={item.projectId}
            onValueChange={(projectId) => projectId !== null && update({ projectId })}
          >
            <SelectTrigger id="kanban-item-project" size="sm">
              <SelectValue>{project?.title ?? gt`Unknown project`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projects
                .filter(({ archivedAt, id }) => archivedAt == null || id === item.projectId)
                .map(({ id, title }) => (
                  <SelectItem key={id} value={id}>
                    {title}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
        </KanbanField>
        <KanbanField label={gt`Start branch`} htmlFor="kanban-item-base-ref">
          <DraftInput
            id="kanban-item-base-ref"
            dir="ltr"
            placeholder={gt`Latest default branch`}
            // The worktree of an item about a pull request starts from that pull request.
            disabled={item.pullRequest !== null}
            value={item.baseRef ?? ""}
            onCommit={(next) => update({ baseRef: next.trim() || null })}
          />
        </KanbanField>
        <KanbanField label={gt`Pull request`} htmlFor="kanban-item-pull-request">
          <DraftInput
            id="kanban-item-pull-request"
            dir="ltr"
            placeholder={gt`None, or a number or link`}
            value={item.pullRequest ?? ""}
            onCommit={(next) => update({ pullRequest: next.trim() || null })}
          />
        </KanbanField>
        <KanbanField label={gt`Model`}>
          <KanbanModelField
            environmentId={environmentId}
            project={project}
            value={item.modelSelection}
            fallback={category?.modelSelection ?? null}
            disabled={false}
            onChange={(modelSelection) => update({ modelSelection })}
          />
        </KanbanField>
        <KanbanField label={gt`Permissions`} htmlFor="kanban-item-permissions">
          <KanbanRuntimeModeField
            id="kanban-item-permissions"
            environmentId={environmentId}
            value={item.runtimeMode}
            disabled={false}
            onChange={(runtimeMode) => update({ runtimeMode })}
          />
        </KanbanField>
      </div>
    </div>
  );
}

function StartedItem({
  item,
  environmentId,
}: {
  readonly item: KanbanItem;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const model = item.start?.modelSelection ?? item.modelSelection;
  const runtimeMode = item.start?.runtimeMode ?? item.runtimeMode;
  return (
    <>
      <Section title={gt`Requirements`}>
        <ChatMarkdown text={item.requirements} cwd={undefined} />
      </Section>
      <Section title={gt`How it ran`}>
        <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-y-1.5">
          <Fact label={gt({ context: "type of work of a kanban item" })`Category`}>
            {item.categoryName}
          </Fact>
          {model === null ? null : (
            <Fact label={gt`Model`}>
              <KanbanModelName environmentId={environmentId} selection={model} />
            </Fact>
          )}
          {runtimeMode === null ? null : (
            <Fact label={gt`Permissions`}>{messages(runtimeModeConfig[runtimeMode].label)}</Fact>
          )}
          {item.baseRef === null ? null : (
            <Fact label={gt`Start branch`}>
              <span className="font-mono">{item.baseRef}</span>
            </Fact>
          )}
          {item.pullRequest === null ? null : (
            <Fact label={gt`Pull request`}>
              <span dir="ltr">{item.pullRequest}</span>
            </Fact>
          )}
        </dl>
      </Section>
      {item.start === null ? null : (
        <Section title={gt`Exact prompt`} startOpen={false}>
          <p
            dir={textDirection(item.start.prompt)}
            className="rounded-lg border bg-muted/40 p-3 text-xs whitespace-pre-wrap wrap-anywhere"
          >
            {item.start.prompt}
          </p>
        </Section>
      )}
    </>
  );
}

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </div>
  );
}

function History({ item }: { readonly item: KanbanItem }) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <Section title={gt`History`}>
      <ol className="space-y-1">
        {item.history.map(({ at, event }) => (
          <li key={`${at}:${event}`} className="grid grid-cols-[8rem_minmax(0,1fr)]">
            <span className="text-muted-foreground tabular-nums">
              {formatDayAwareTimestamp(at, timestampFormat, undefined, undefined, messages)}
            </span>
            <span>{kanbanHistoryLabel(event, messages)}</span>
          </li>
        ))}
      </ol>
    </Section>
  );
}

function Section({
  title,
  startOpen = true,
  children,
}: {
  readonly title: string;
  readonly startOpen?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen);
  return (
    <section className="space-y-1 text-sm">
      <div className="-mx-2">
        <CollapsibleSectionHeader expanded={open} onClick={() => setOpen(!open)}>
          {title}
        </CollapsibleSectionHeader>
      </div>
      {open ? children : null}
    </section>
  );
}
