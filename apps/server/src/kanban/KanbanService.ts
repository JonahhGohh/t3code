import {
  CommandId,
  KanbanItemId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type KanbanCategoryId,
} from "@t3tools/contracts/baseSchemas";
import {
  KanbanCategory,
  KanbanError,
  KanbanHistoryEntry,
  KanbanItem,
  KanbanStart,
  type KanbanBoard,
  type KanbanConfigureInput,
  type KanbanItemState,
  type KanbanItemStatus,
  type KanbanItemSummary,
  type KanbanListPastInput,
  type KanbanListPastResult,
  type KanbanMoveItemInput,
  type KanbanUpdateItemInput,
} from "@t3tools/contracts/kanban";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  resolveThreadAwarenessPhaseV2,
  subagentUserWait,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import {
  makeKeyedCoalescingWorker,
  type KeyedCoalescingWorker,
} from "@t3tools/shared/KeyedCoalescingWorker";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { providerOptionDescriptors, withoutAgentModePicks } from "../mcp/delegatedTaskModes.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { runKanbanMigrations } from "./kanbanMigrations.ts";

// A queued message or a background wake can start the next run right after one ends, so an item
// keeps its slot until its thread stays quiet this long.
const QUIET_BEFORE_REVIEW = Duration.seconds(5);
// A declined restart continuation emits no event, so an interrupted run is read again.
const RESTART_RECHECK = Duration.seconds(30);
const PAST_PAGE_SIZE = 50;
const RESULT_MAX_LENGTH = 20_000;

/** Only these events can change whether an item's agent works, or whether its thread is settled. */
const affectsItem = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "provider-thread.updated" ||
  event.type === "subagent.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && turnItemCanChangeUserWait(event.payload));

interface ItemRow {
  readonly item_id: KanbanItemId;
  readonly title: string;
  readonly requirements: string;
  readonly project_id: ProjectId;
  readonly category_id: KanbanCategoryId;
  readonly category_name: string | null;
  readonly live_category_name: string | null;
  readonly state: KanbanItemState;
  readonly status: KanbanItemStatus | null;
  readonly base_ref: string | null;
  readonly pull_request: string | null;
  readonly model_selection_json: string | null;
  readonly runtime_mode: RuntimeMode | null;
  readonly runtime_mode_ceiling: RuntimeMode | null;
  readonly source_thread_id: ThreadId | null;
  readonly thread_id: ThreadId | null;
  readonly start_json: string | null;
  readonly last_run_id: string | null;
  readonly limit_run_id: string | null;
  readonly result: string | null;
  readonly error: string | null;
  readonly history_json: string;
  readonly revision: number;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly settled_at: string | null;
}

type SummaryRow = Pick<
  ItemRow,
  | "item_id"
  | "title"
  | "project_id"
  | "category_id"
  | "category_name"
  | "live_category_name"
  | "state"
  | "status"
  | "thread_id"
  | "revision"
  | "created_at"
  | "started_at"
  | "finished_at"
  | "settled_at"
>;

const ModelSelectionJson = Schema.fromJsonString(ModelSelection);
const StartJson = Schema.fromJsonString(KanbanStart);
const HistoryJson = Schema.fromJsonString(Schema.Array(KanbanHistoryEntry));
const encodeModelSelection = Schema.encodeSync(ModelSelectionJson);
const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelectionJson);
const encodeStart = Schema.encodeSync(StartJson);
const decodeStart = Schema.decodeUnknownEffect(StartJson);
const encodeHistory = Schema.encodeSync(HistoryJson);
const decodeHistory = Schema.decodeUnknownEffect(HistoryJson);

const nullable =
  <A, E>(decode: (value: unknown) => Effect.Effect<A, E>) =>
  (value: string | null): Effect.Effect<A | null, E> =>
    value === null ? Effect.succeed(null) : decode(value);

const summaryOf = (row: SummaryRow): KanbanItemSummary => ({
  id: row.item_id,
  title: row.title,
  projectId: row.project_id,
  categoryId: row.category_id,
  categoryName: row.category_name ?? row.live_category_name ?? "",
  state: row.state,
  status: row.status,
  threadId: row.thread_id,
  revision: row.revision,
  createdAt: row.created_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  settledAt: row.settled_at,
});

/** The first message of an item's thread. The page shows it in full, so nothing here is hidden. */
const kanbanPrompt = (input: {
  readonly categoryPrompt: string;
  readonly title: string;
  readonly requirements: string;
  readonly pullRequest: string | null;
  readonly sourceThreadId: ThreadId | null;
}): string =>
  [
    input.categoryPrompt.trim(),
    `# ${input.title}`,
    input.pullRequest === null ? "" : `Pull request: ${input.pullRequest}`,
    input.requirements,
    input.sourceThreadId === null
      ? ""
      : `This work was planned in T3 thread ${input.sourceThreadId}. If the requirements are not clear, read that thread with t3_thread_read.`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");

/** One entry for each change; a repeat of the newest event only moves its time. */
const withHistory = (
  history: ReadonlyArray<KanbanHistoryEntry>,
  entry: KanbanHistoryEntry,
): ReadonlyArray<KanbanHistoryEntry> =>
  history.at(-1)?.event === entry.event ? [...history.slice(0, -1), entry] : [...history, entry];

class KanbanStartError extends Schema.TaggedError<KanbanStartError>()("KanbanStartError", {
  reason: Schema.Literals(["project_not_found", "category_not_found", "no_model", "no_worktree"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "project_not_found":
        return "The project of this item does not exist.";
      case "category_not_found":
        return "The category of this item does not exist.";
      case "no_model":
        return "The project has no default model. Select a model for the item or its category.";
      case "no_worktree":
        return "Could not make a worktree for the pull request.";
    }
  }
}

export interface KanbanAddItemInput {
  readonly title: string;
  readonly requirements: string;
  readonly projectId: ProjectId;
  readonly categoryId: KanbanCategoryId;
  readonly baseRef: string | null;
  readonly pullRequest: string | null;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode | null;
  /** An item never gets more access than the caller that added it, unless the user edits the item. */
  readonly runtimeModeCeiling: RuntimeMode | null;
  readonly sourceThreadId: ThreadId | null;
}

export class KanbanService extends Context.Service<
  KanbanService,
  {
    readonly subscribe: () => Stream.Stream<KanbanBoard, KanbanError>;
    /** Whether the queue is on, for keep-awake: it also waits for usage limits with no run active. */
    readonly playing: Stream.Stream<boolean>;
    readonly listCategories: () => Effect.Effect<ReadonlyArray<KanbanCategory>, KanbanError>;
    readonly getItem: (itemId: KanbanItemId) => Effect.Effect<KanbanItem, KanbanError>;
    readonly listPast: (
      input: KanbanListPastInput,
    ) => Effect.Effect<KanbanListPastResult, KanbanError>;
    readonly configure: (input: KanbanConfigureInput) => Effect.Effect<void, KanbanError>;
    readonly addItem: (input: KanbanAddItemInput) => Effect.Effect<KanbanItem, KanbanError>;
    readonly updateItem: (input: KanbanUpdateItemInput) => Effect.Effect<void, KanbanError>;
    readonly moveItem: (input: KanbanMoveItemInput) => Effect.Effect<void, KanbanError>;
    readonly settleItem: (itemId: KanbanItemId) => Effect.Effect<void, KanbanError>;
    readonly deleteItem: (itemId: KanbanItemId) => Effect.Effect<void, KanbanError>;
    readonly saveCategory: (input: KanbanCategory) => Effect.Effect<void, KanbanError>;
    readonly deleteCategory: (categoryId: KanbanCategoryId) => Effect.Effect<void, KanbanError>;
  }
>()("t3/kanban/KanbanService") {}

const isKanbanError = Schema.is(KanbanError);
const storageFailed = Effect.mapError((cause: unknown) =>
  isKanbanError(cause) ? cause : new KanbanError({ reason: "storage_failed", cause }),
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
  const scope = yield* Effect.scope;

  // Every change re-emits the board; a slow subscriber needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  // Reads the free slots and fills them, so two starts never take the same slot.
  const queueLock = yield* Semaphore.make(1);
  const rechecks = yield* FiberMap.make<KanbanItemId>();
  const itemByThread = new Map<ThreadId, KanbanItemId>();
  /** T3 subagents that wait for the user, with what they wait for. */
  const childWaits = new Map<
    ThreadId,
    { readonly itemId: KanbanItemId; readonly status: "question" | "approval" }
  >();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const selectItems = (
    where: ReturnType<typeof sql.literal> | ReturnType<typeof sql>,
  ) => sql<ItemRow>`
    SELECT item.*, category.name AS live_category_name
    FROM kanban_items AS item
    LEFT JOIN kanban_categories AS category ON category.category_id = item.category_id
    WHERE ${where}
  `;
  const summaryColumns = sql.literal(`
    item.item_id, item.title, item.project_id, item.category_id, item.category_name,
    category.name AS live_category_name, item.state, item.status, item.thread_id, item.revision,
    item.created_at, item.started_at, item.finished_at, item.settled_at
  `);
  const findItem = (itemId: KanbanItemId) =>
    selectItems(sql`item.item_id = ${itemId}`).pipe(Effect.map((rows) => rows[0]));
  const requireItem = (itemId: KanbanItemId) =>
    findItem(itemId).pipe(
      storageFailed,
      Effect.filterOrFail(
        (row) => row !== undefined,
        () => new KanbanError({ reason: "item_not_found" }),
      ),
    );

  const readCategories = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly category_id: KanbanCategoryId;
      readonly name: string;
      readonly prompt: string;
      readonly model_selection_json: string | null;
      readonly runtime_mode: RuntimeMode | null;
    }>`SELECT * FROM kanban_categories ORDER BY rowid`;
    return yield* Effect.forEach(rows, (row) =>
      nullable(decodeModelSelection)(row.model_selection_json).pipe(
        // A model selection this version cannot read must not hide the whole board.
        Effect.orElseSucceed(() => null),
        Effect.map((modelSelection): KanbanCategory => ({
          id: row.category_id,
          name: row.name,
          prompt: row.prompt,
          modelSelection,
          runtimeMode: row.runtime_mode,
        })),
      ),
    );
  });
  const readControls = sql<{ readonly playing: number; readonly item_limit: number }>`
    SELECT playing, item_limit FROM kanban_board WHERE id = 1
  `.pipe(Effect.map(([row]) => ({ playing: row?.playing === 1, limit: row?.item_limit ?? 1 })));

  const readBoard = Effect.gen(function* () {
    const controls = yield* readControls;
    const items = yield* sql<SummaryRow>`
      SELECT ${summaryColumns}
      FROM kanban_items AS item
      LEFT JOIN kanban_categories AS category ON category.category_id = item.category_id
      WHERE item.settled_at IS NULL
      ORDER BY
        CASE item.state WHEN 'todo' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
        CASE item.state WHEN 'todo' THEN item.order_key END,
        CASE item.state WHEN 'in_progress' THEN item.started_at ELSE item.finished_at END DESC
    `;
    const [past] = yield* sql<{ readonly count: number; readonly revision: number | null }>`
      SELECT COUNT(*) AS count, SUM(revision) AS revision
      FROM kanban_items WHERE settled_at IS NOT NULL
    `;
    return {
      ...controls,
      items: items.map(summaryOf),
      categories: yield* readCategories,
      pastCount: past?.count ?? 0,
      pastRevision: past?.revision ?? 0,
    };
  }).pipe(storageFailed);

  const getItem: KanbanService["Service"]["getItem"] = Effect.fn("KanbanService.getItem")(
    function* (itemId) {
      const row = yield* requireItem(itemId);
      return yield* Effect.all({
        modelSelection: nullable(decodeModelSelection)(row.model_selection_json),
        start: nullable(decodeStart)(row.start_json),
        history: decodeHistory(row.history_json),
      }).pipe(
        storageFailed,
        Effect.map((decoded): KanbanItem => ({
          ...summaryOf(row),
          ...decoded,
          requirements: row.requirements,
          baseRef: row.base_ref,
          pullRequest: row.pull_request,
          runtimeMode: row.runtime_mode,
          sourceThreadId: row.source_thread_id,
          result: row.result,
          error: row.error,
        })),
      );
    },
  );

  /** Where the item works: the pull request's branch, else a new worktree, else the folder itself. */
  const workspaceFor = Effect.fn("KanbanService.workspaceFor")(function* (
    row: ItemRow,
    threadId: ThreadId,
    workspaceRoot: string,
    startFromOrigin: boolean,
  ) {
    if (row.pull_request !== null) {
      const prepared = yield* gitWorkflow.preparePullRequestThread({
        cwd: workspaceRoot,
        reference: row.pull_request,
        mode: "worktree",
        threadId,
      });
      if (prepared.worktreePath === null)
        return yield* new KanbanStartError({ reason: "no_worktree" });
      return {
        type: "existing_worktree" as const,
        worktreePath: prepared.worktreePath,
        branch: prepared.branch,
      };
    }
    if (yield* folders.isScratchProject(row.project_id)) return { type: "root" as const };
    const strategy =
      row.base_ref !== null
        ? { type: "worktree" as const, baseRef: row.base_ref, startFromOrigin }
        : yield* git.resolvePrimaryRemoteName(workspaceRoot).pipe(
            Effect.flatMap((remote) =>
              git
                .resolveDefaultBranchName(workspaceRoot, remote)
                .pipe(Effect.map((branch) => (branch === null ? null : `${remote}/${branch}`))),
            ),
            Effect.orElseSucceed(() => null),
            Effect.map((baseRef) =>
              baseRef === null
                ? { type: "worktree" as const, baseRef: "HEAD", startFromOrigin: false }
                : { type: "worktree" as const, baseRef, startFromOrigin: true },
            ),
          );
    if (!(yield* launches.isNonGitProject(row.project_id))) return strategy;
    return yield* launches
      .resolveClientWorkspaceStrategy({ projectId: row.project_id, workspaceStrategy: strategy })
      .pipe(Effect.orElseSucceed(() => ({ type: "root" as const })));
  });

  const resolveStart = Effect.fn("KanbanService.resolveStart")(function* (row: ItemRow) {
    // A start that a server restart cut off continues with what it already recorded.
    const recorded = yield* nullable(decodeStart)(row.start_json);
    const project = yield* projects.getById(row.project_id);
    if (Option.isNone(project)) return yield* new KanbanStartError({ reason: "project_not_found" });
    const category = (yield* readCategories).find(({ id }) => id === row.category_id);
    const defaults = resolveProjectSettings(
      yield* settings.getSettings,
      row.project_id,
      project.value,
    ).settings;
    const base = {
      workspaceRoot: project.value.workspaceRoot,
      startFromOrigin: defaults.newWorktreesStartFromOrigin,
      categoryName: row.category_name ?? category?.name ?? "",
    };
    if (recorded !== null) return { ...base, start: recorded };
    if (category === undefined)
      return yield* new KanbanStartError({ reason: "category_not_found" });
    const models = { settings: defaults, providers: yield* providers.getProviders };
    const inherited =
      category.modelSelection ??
      resolveNewThreadModelSelection({
        defaultSelection: replaceHiddenModel(
          models,
          row.project_id,
          defaults.defaultModelSelection,
        ),
        fallbackSelection: replaceHiddenModel(
          models,
          row.project_id,
          defaults.fallbackModelSelection,
        ),
        ...models,
        projectId: row.project_id,
        now: DateTime.toEpochMillis(yield* DateTime.now),
      }).selection;
    const wanted = category.runtimeMode ?? defaults.defaultRuntimeMode;
    const ceiling = row.runtime_mode_ceiling;
    const runtimeMode =
      row.runtime_mode ??
      (ceiling !== null && isRuntimeModeAbove(wanted, ceiling) ? ceiling : wanted);
    const heldToCeiling =
      ceiling !== null && ceiling !== "full-access" && !isRuntimeModeAbove(runtimeMode, ceiling);
    const modelSelection =
      (yield* nullable(decodeModelSelection)(row.model_selection_json)) ??
      // An agent's own session mode in a saved selection could skip the approvals of the ceiling.
      (heldToCeiling && inherited?.options !== undefined
        ? {
            ...inherited,
            options:
              withoutAgentModePicks(
                inherited.options,
                providerOptionDescriptors(
                  models.providers.find(({ instanceId }) => instanceId === inherited.instanceId),
                ),
              ) ?? [],
          }
        : inherited);
    if (modelSelection == null) return yield* new KanbanStartError({ reason: "no_model" });
    const start: KanbanStart = {
      prompt: kanbanPrompt({
        categoryPrompt: category.prompt,
        title: row.title,
        requirements: row.requirements,
        pullRequest: row.pull_request,
        sourceThreadId: row.source_thread_id,
      }),
      modelSelection,
      runtimeMode,
    };
    return { ...base, start };
  });

  const launchItem = Effect.fn("KanbanService.launchItem")(function* (itemId: KanbanItemId) {
    const row = yield* findItem(itemId);
    if (row === undefined || row.state !== "in_progress") return;
    const { start, workspaceRoot, startFromOrigin, categoryName } = yield* resolveStart(row);
    // Replays of the same start find the thread they already made.
    const threadId = ThreadId.make(itemId);
    const commandId = CommandId.make(`kanban-start:${itemId}`);
    yield* sql`
      UPDATE kanban_items
      SET thread_id = ${threadId}, start_json = ${encodeStart(start)},
        category_name = ${categoryName}, revision = revision + 1
      WHERE item_id = ${itemId}
    `;
    itemByThread.set(threadId, itemId);
    yield* notifyChanged;
    const workspaceStrategy = yield* workspaceFor(row, threadId, workspaceRoot, startFromOrigin);
    // The branch can go away while the item waits, and a launch would then use the default branch.
    if (row.base_ref !== null)
      yield* launches.checkWorktreeBase({
        projectId: row.project_id,
        workspaceStrategy,
        commandId,
      });
    yield* launches.launch({
      commandId,
      threadId,
      projectId: row.project_id,
      title: row.title,
      titleRenamed: true,
      modelSelection: start.modelSelection,
      runtimeMode: start.runtimeMode,
      interactionMode: "default",
      workspaceStrategy,
      initialMessage: { messageId: MessageId.make(commandId), text: start.prompt, attachments: [] },
      kanbanItemId: itemId,
      // An agent wrote the item, so the project's setup scripts run only with Full access.
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const failStart = Effect.fn("KanbanService.failStart")(function* (
    itemId: KanbanItemId,
    cause: Cause.Cause<unknown>,
  ) {
    yield* Effect.logWarning("Could not start a kanban item", { itemId, cause });
    const row = yield* findItem(itemId);
    if (row === undefined || row.state !== "in_progress") return;
    const now = yield* nowIso;
    const error = Cause.squash(cause);
    const thread =
      row.thread_id === null
        ? null
        : yield* threads.getThreadShell(row.thread_id).pipe(Effect.orElseSucceed(() => null));
    const history = withHistory(yield* decodeHistory(row.history_json), {
      at: now,
      event: "failed",
    });
    yield* sql`
      UPDATE kanban_items
      SET state = 'review', status = 'failed', finished_at = ${now},
        thread_id = ${thread === null ? null : row.thread_id},
        error = ${error instanceof Error ? error.message : "The thread did not start."},
        history_json = ${encodeHistory(history)}, revision = revision + 1
      WHERE item_id = ${itemId}
    `;
    yield* notifyChanged;
  });

  // Making a worktree can take minutes, so a start never holds the queue.
  const startInBackground = (itemId: KanbanItemId): Effect.Effect<void> =>
    launchItem(itemId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : failStart(itemId, cause).pipe(Effect.andThen(Effect.suspend(() => fillSlots))),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not record a failed kanban start", { itemId, cause }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  /** Starts To do items in order while slots are free, and turns Play off once all work is done. */
  const fillSlots: Effect.Effect<void> = Effect.gen(function* () {
    const { playing, limit } = yield* readControls;
    if (!playing) return;
    const active = yield* sql<{ readonly status: KanbanItemStatus | null }>`
      SELECT status FROM kanban_items WHERE state = 'in_progress' AND settled_at IS NULL
    `;
    // A new item would only reach the same limit.
    if (active.some(({ status }) => status === "usage_limit")) return;
    const next = yield* sql<{ readonly item_id: KanbanItemId; readonly history_json: string }>`
      SELECT item_id, history_json FROM kanban_items
      WHERE state = 'todo' AND settled_at IS NULL
      ORDER BY order_key LIMIT ${Math.max(0, limit - active.length)}
    `;
    if (next.length === 0) {
      if (active.length > 0) return;
      yield* sql`UPDATE kanban_board SET playing = 0 WHERE id = 1`;
      return yield* notifyChanged;
    }
    const now = yield* nowIso;
    for (const row of next) {
      const history = withHistory(yield* decodeHistory(row.history_json), {
        at: now,
        event: "started",
      });
      yield* sql`
        UPDATE kanban_items
        SET state = 'in_progress', status = 'working', started_at = ${now},
          history_json = ${encodeHistory(history)}, revision = revision + 1
        WHERE item_id = ${row.item_id}
      `;
    }
    yield* notifyChanged;
    yield* Effect.forEach(next, (row) => startInBackground(row.item_id), { discard: true });
  }).pipe(
    queueLock.withPermits(1),
    Effect.catchCause((cause) => Effect.logWarning("Could not start kanban items", { cause })),
    Effect.withSpan("KanbanService.fillSlots"),
  );

  interface Reading {
    readonly status: KanbanItemStatus;
    readonly error?: string | null;
    readonly recheck?: true;
    readonly limitRunId?: string;
  }

  /** What the thread does now, or how it stopped. */
  const readStatus = Effect.fn("KanbanService.readStatus")(function* (
    row: ItemRow,
    shell: OrchestrationV2ThreadShell,
  ): Effect.fn.Return<
    Reading,
    | Orchestrator.OrchestratorV2Error
    | ThreadManagement.ThreadManagementProviderInstanceDisabledError
  > {
    if (shell.deletedAt !== null || shell.archivedAt !== null) {
      return row.state === "in_progress" || row.status === null || row.status === "working"
        ? { status: "stopped" }
        : { status: row.status, error: row.error };
    }
    const phase = resolveThreadAwarenessPhaseV2(shell, null);
    if (phase === "waiting_for_input") return { status: "question" };
    if (phase === "waiting_for_approval") return { status: "approval" };
    if (phase === "starting" || phase === "running") {
      const wait = [...childWaits.values()].find(({ itemId }) => itemId === row.item_id);
      return { status: wait?.status ?? "working" };
    }
    if (shell.status === "idle" || shell.status === "queued") return { status: "working" };

    const { runs } = yield* threads.getThreadRecords(shell.id, ["runs"], { latestRunLimit: 1 });
    const run = runs.at(-1);
    if (run !== undefined && (yield* orchestrator.restartContinuationPending(run)))
      return { status: "working", recheck: true };

    if (phase === "completed") {
      if (shell.latestRunStopRequested === true) return { status: "stopped" };
      // The agent ended its turn on tool calls that the provider blocked.
      return { status: shell.latestRunPermissionDenied === true ? "approval" : "finished" };
    }
    if (shell.latestRunStopRequested === true) return { status: "stopped" };
    const failed: Reading = { status: "failed", error: shell.lastError ?? null };
    const resetAt = shell.usageLimitResetAt;
    // A limit that already ended when the run failed never resumes.
    if (
      phase !== "failed" ||
      shell.lastErrorClass !== "usage_limit" ||
      resetAt == null ||
      shell.latestRunId === null ||
      Date.parse(resetAt) <= DateTime.toEpochMillis(shell.latestRunCompletedAt ?? shell.updatedAt)
    )
      return failed;
    const recovery =
      shell.limitRecovery?.runId === shell.latestRunId ? shell.limitRecovery : undefined;
    if (recovery?.autoResume === true) return { status: "usage_limit" };
    // In Review the thread is an ordinary one, so its own settings decide. An item that already
    // asked to resume this run and does not anymore was changed by the user.
    if (row.state !== "in_progress" || row.limit_run_id === shell.latestRunId) return failed;
    const limited: Reading = { status: "usage_limit", limitRunId: shell.latestRunId };
    return yield* threads
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`kanban-limit:${shell.latestRunId}`),
        threadId: shell.id,
        limitRecovery: { runId: shell.latestRunId, resetAt, autoResume: true, snooze: false },
      })
      .pipe(
        Effect.as(limited),
        // Without a resume the item would keep its slot and hold the queue.
        Effect.catch((cause) =>
          Effect.logWarning("Could not resume a kanban item after its usage limit", { cause }).pipe(
            Effect.as(failed),
          ),
        ),
      );
  });

  const readReply = Effect.fn("KanbanService.readReply")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const run = runs[0];
    if (run === undefined) return null;
    const records = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems", "providerTurns"],
      {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      },
    );
    // Its text also carries notices for a parent agent; the item shows only what this agent said.
    const { messageId, turnItemId } = subagentResultForRun(records, run);
    const item = records.turnItems.find(({ id }) => id === turnItemId);
    const text = (
      records.messages.find(({ id }) => id === messageId)?.text ??
      (item?.type === "assistant_message" ? item.text : "")
    ).trim();
    return text === "" ? null : text.slice(0, RESULT_MAX_LENGTH);
  });

  /** Moves the item to where its thread is now. */
  const syncItem = Effect.fn("KanbanService.syncItem")(function* (
    itemId: KanbanItemId,
    quiet: boolean,
  ) {
    const row = yield* findItem(itemId);
    if (row === undefined || row.thread_id === null) return;
    const shell = yield* threads.getThreadShell(row.thread_id);
    // Its worktree is still in preparation.
    if (shell === null) return;
    const reading = yield* readStatus(row, shell);
    const { status } = reading;
    const works = status === "working" || status === "usage_limit";
    if (reading.recheck === true) yield* recheckAfter(itemId, RESTART_RECHECK, false);
    const waitsForUser = status === "question" || status === "approval";
    if (row.state === "in_progress" && !works && !waitsForUser && !quiet)
      return yield* recheckAfter(itemId, QUIET_BEFORE_REVIEW, true);

    const state: KanbanItemState = row.state === "in_progress" && works ? "in_progress" : "review";
    const closedAt =
      shell.deletedAt ??
      shell.archivedAt ??
      (shell.settledOverride === "settled" ? (shell.settledAt ?? shell.updatedAt) : null);
    const settledAt = state === "review" && closedAt !== null ? DateTime.formatIso(closedAt) : null;
    const statusChanged = status !== row.status || shell.latestRunId !== row.last_run_id;
    const limitRunId = reading.limitRunId ?? row.limit_run_id;
    if (
      !statusChanged &&
      state === row.state &&
      settledAt === row.settled_at &&
      limitRunId === row.limit_run_id
    )
      return;

    const now = yield* nowIso;
    let history = yield* decodeHistory(row.history_json);
    if (statusChanged && status !== "working")
      history = withHistory(history, { at: now, event: status });
    if ((settledAt === null) !== (row.settled_at === null))
      history = withHistory(history, {
        at: now,
        event: settledAt === null ? "reopened" : "settled",
      });
    const reply =
      statusChanged && !works && shell.latestRunId !== null
        ? yield* readReply(row.thread_id, shell.latestRunId)
        : row.result;
    yield* sql`
      UPDATE kanban_items
      SET state = ${state}, status = ${status}, last_run_id = ${shell.latestRunId},
        limit_run_id = ${limitRunId}, result = ${reply ?? row.result},
        error = ${works ? null : (reading.error ?? null)},
        finished_at = ${statusChanged && !works ? now : row.finished_at},
        settled_at = ${settledAt}, history_json = ${encodeHistory(history)},
        revision = revision + 1
      WHERE item_id = ${itemId}
    `;
    yield* notifyChanged;
    // A slot opened, or the usage limit ended.
    if (row.state === "in_progress") yield* fillSlots;
  });

  const syncs: KeyedCoalescingWorker<KanbanItemId, boolean> = yield* makeKeyedCoalescingWorker<
    KanbanItemId,
    boolean,
    never,
    never
  >({
    merge: (current, next) => current && next,
    process: (itemId, quiet) =>
      syncItem(itemId, quiet).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not update a kanban item", { itemId, cause }),
        ),
      ),
  });
  const recheckAfter = (
    itemId: KanbanItemId,
    delay: Duration.Duration,
    quiet: boolean,
  ): Effect.Effect<void> =>
    Effect.sleep(delay).pipe(
      Effect.andThen(syncs.enqueue(itemId, quiet)),
      FiberMap.run(rechecks, itemId),
      Effect.asVoid,
    );

  const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    // Untraced: this sees every lifecycle event of every thread, and most are not the kanban's.
    if (itemByThread.size === 0 || !affectsItem(event)) return;
    const itemId = itemByThread.get(event.threadId);
    if (itemId !== undefined) {
      // New activity starts the quiet time again.
      yield* FiberMap.remove(rechecks, itemId);
      return yield* syncs.enqueue(itemId, false);
    }
    if (
      event.type !== "runtime-request.updated" &&
      event.type !== "turn-item.updated" &&
      !childWaits.has(event.threadId)
    )
      return;
    const child = yield* threads.getThreadShell(event.threadId);
    const parentItemId = child === null ? undefined : itemByThread.get(child.lineage.rootThreadId);
    if (child === null || parentItemId === undefined) return;
    const wait = subagentUserWait(child);
    if (wait === null) {
      if (!childWaits.delete(event.threadId)) return;
    } else {
      childWaits.set(event.threadId, {
        itemId: parentItemId,
        status: wait.waitsForInput ? "question" : "approval",
      });
    }
    yield* syncs.enqueue(parentItemId, false);
  });

  const startUp = Effect.gen(function* () {
    yield* runKanbanMigrations;
    const rows = yield* sql<{
      readonly item_id: KanbanItemId;
      readonly thread_id: ThreadId | null;
      readonly state: KanbanItemState;
      readonly settled_at: string | null;
    }>`SELECT item_id, thread_id, state, settled_at FROM kanban_items`;
    for (const row of rows) {
      if (row.thread_id !== null) itemByThread.set(row.thread_id, row.item_id);
    }
    yield* forkParked(
      orchestrator
        .streamReactorEvents("withTurnItems")
        .pipe(
          Stream.runForEach((event) =>
            onEvent(event).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not follow a kanban thread", { cause }),
              ),
            ),
          ),
        ),
    );
    // Threads can change while no server runs, so each open item is read once.
    yield* forkParked(
      Effect.gen(function* () {
        for (const row of rows) {
          if (row.settled_at !== null || row.state === "todo") continue;
          const shell =
            row.thread_id === null ? null : yield* threads.getThreadShell(row.thread_id);
          if (shell !== null) yield* syncs.enqueue(row.item_id, false);
          else if (row.state === "in_progress") yield* startInBackground(row.item_id);
        }
        yield* fillSlots;
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not resume the kanban", { cause })),
      ),
    );
  });
  yield* startUp;

  const boards = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading to buffer concurrent changes.
      const subscription = yield* PubSub.subscribe(changes);
      return Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(subscription));
    }),
  );

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      storageFailed,
      Effect.flatMap((project) =>
        Option.isNone(project)
          ? Effect.fail(new KanbanError({ reason: "project_not_found" }))
          : Effect.void,
      ),
    );
  const requireCategory = (categoryId: KanbanCategoryId) =>
    sql`SELECT 1 FROM kanban_categories WHERE category_id = ${categoryId}`.pipe(
      storageFailed,
      Effect.flatMap((rows) =>
        rows.length === 0
          ? Effect.fail(new KanbanError({ reason: "category_not_found" }))
          : Effect.void,
      ),
    );

  /** An item starts with nobody there to correct it, so a wrong branch fails when it is saved. */
  const requireBaseRef = (projectId: ProjectId, baseRef: string | null) =>
    baseRef === null
      ? Effect.void
      : launches
          .checkWorktreeBase({ projectId, workspaceStrategy: { type: "worktree", baseRef } })
          .pipe(Effect.mapError((cause) => new KanbanError({ reason: "base_ref_invalid", cause })));

  return KanbanService.of({
    subscribe: () => boards.pipe(Stream.mapEffect(() => readBoard)),
    playing: boards.pipe(
      Stream.mapEffect(() => readControls.pipe(Effect.orElseSucceed(() => ({ playing: false })))),
      Stream.map(({ playing }) => playing),
      Stream.changes,
    ),
    listCategories: Effect.fn("KanbanService.listCategories")(() =>
      readCategories.pipe(storageFailed),
    ),
    getItem,
    listPast: Effect.fn("KanbanService.listPast")(function* (input) {
      const words = (input.query ?? "").trim().split(/\s+/u).filter(Boolean);
      const matches = words.map((word) => {
        const pattern = `%${word.replace(/[\\%_]/gu, "\\$&")}%`;
        return sql`(item.title LIKE ${pattern} ESCAPE '\\' OR item.requirements LIKE ${pattern} ESCAPE '\\' OR item.result LIKE ${pattern} ESCAPE '\\')`;
      });
      const at = input.cursor?.indexOf("|") ?? -1;
      const after =
        input.cursor === undefined || at === -1
          ? []
          : [
              sql`(item.settled_at, item.item_id) < (${input.cursor.slice(0, at)}, ${input.cursor.slice(at + 1)})`,
            ];
      const rows = yield* sql<SummaryRow>`
        SELECT ${summaryColumns}
        FROM kanban_items AS item
        LEFT JOIN kanban_categories AS category ON category.category_id = item.category_id
        WHERE ${sql.and([sql`item.settled_at IS NOT NULL`, ...after, ...matches])}
        ORDER BY item.settled_at DESC, item.item_id DESC
        LIMIT ${PAST_PAGE_SIZE + 1}
      `.pipe(storageFailed);
      const items = rows.slice(0, PAST_PAGE_SIZE).map(summaryOf);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > PAST_PAGE_SIZE && last !== undefined
            ? `${last.settledAt}|${last.id}`
            : null,
      };
    }),
    configure: Effect.fn("KanbanService.configure")(function* (input) {
      yield* sql`
        UPDATE kanban_board
        SET playing = COALESCE(${input.playing === undefined ? null : input.playing ? 1 : 0}, playing),
          item_limit = COALESCE(${input.limit ?? null}, item_limit)
        WHERE id = 1
      `.pipe(storageFailed);
      yield* notifyChanged;
      yield* fillSlots;
    }),
    addItem: Effect.fn("KanbanService.addItem")(function* (input) {
      yield* requireProject(input.projectId);
      yield* requireCategory(input.categoryId);
      yield* requireBaseRef(input.projectId, input.baseRef);
      const itemId = KanbanItemId.make(yield* randomUuidV4);
      const now = yield* nowIso;
      const selection = input.modelSelection;
      yield* sql`
        INSERT INTO kanban_items (
          item_id, title, requirements, project_id, category_id, state, order_key, base_ref,
          pull_request, model_selection_json, runtime_mode, runtime_mode_ceiling,
          source_thread_id, history_json, revision, created_at
        )
        SELECT ${itemId}, ${input.title}, ${input.requirements}, ${input.projectId},
          ${input.categoryId}, 'todo', COALESCE(MAX(order_key), 0) + 1, ${input.baseRef},
          ${input.pullRequest}, ${selection === null ? null : encodeModelSelection(selection)},
          ${input.runtimeMode}, ${input.runtimeModeCeiling}, ${input.sourceThreadId},
          ${encodeHistory([{ at: now, event: "created" }])}, 1, ${now}
        FROM kanban_items
      `.pipe(storageFailed);
      yield* notifyChanged;
      yield* fillSlots;
      return yield* getItem(itemId);
    }),
    updateItem: Effect.fn("KanbanService.updateItem")(function* (input) {
      if (input.projectId !== undefined) yield* requireProject(input.projectId);
      if (input.categoryId !== undefined) yield* requireCategory(input.categoryId);
      const row = yield* requireItem(input.itemId);
      if (input.baseRef !== undefined && input.baseRef !== row.base_ref)
        yield* requireBaseRef(input.projectId ?? row.project_id, input.baseRef);
      const history = withHistory(yield* decodeHistory(row.history_json).pipe(storageFailed), {
        at: yield* nowIso,
        event: "edited",
      });
      const selection = input.modelSelection;
      const updated = yield* sql`
        UPDATE kanban_items
        SET title = ${input.title ?? row.title},
          requirements = ${input.requirements ?? row.requirements},
          category_id = ${input.categoryId ?? row.category_id},
          project_id = ${input.projectId ?? row.project_id},
          base_ref = ${input.baseRef === undefined ? row.base_ref : input.baseRef},
          pull_request = ${input.pullRequest === undefined ? row.pull_request : input.pullRequest},
          model_selection_json = ${
            selection === undefined
              ? row.model_selection_json
              : selection === null
                ? null
                : encodeModelSelection(selection)
          },
          runtime_mode = ${input.runtimeMode === undefined ? row.runtime_mode : input.runtimeMode},
          history_json = ${encodeHistory(history)}, revision = revision + 1
        WHERE item_id = ${input.itemId} AND state = 'todo'
        RETURNING item_id
      `.pipe(storageFailed);
      if (updated.length === 0) return yield* new KanbanError({ reason: "already_started" });
      yield* notifyChanged;
    }),
    moveItem: Effect.fn("KanbanService.moveItem")(function* (input) {
      yield* Effect.gen(function* () {
        const rows = yield* sql<{ readonly item_id: KanbanItemId }>`
          SELECT item_id FROM kanban_items WHERE state = 'todo' ORDER BY order_key
        `;
        const order = rows.map((row) => row.item_id).filter((id) => id !== input.itemId);
        if (order.length === rows.length)
          return yield* new KanbanError({ reason: "already_started" });
        const at = input.beforeItemId === null ? -1 : order.indexOf(input.beforeItemId);
        order.splice(at === -1 ? order.length : at, 0, input.itemId);
        yield* Effect.forEach(
          order,
          (id, index) =>
            sql`UPDATE kanban_items SET order_key = ${index + 1} WHERE item_id = ${id}`,
          { discard: true },
        );
      }).pipe(sql.withTransaction, queueLock.withPermits(1), storageFailed);
      yield* notifyChanged;
    }),
    settleItem: Effect.fn("KanbanService.settleItem")(function* (itemId) {
      const row = yield* requireItem(itemId);
      if (row.settled_at !== null) return;
      if (row.state !== "review" || row.status === "working")
        return yield* new KanbanError({ reason: "still_working" });
      const shell =
        row.thread_id === null
          ? null
          : yield* threads.getThreadShell(row.thread_id).pipe(storageFailed);
      if (shell !== null && shell.deletedAt === null) {
        yield* threads
          .closeThread({
            action: "settle",
            threadId: shell.id,
            commandId: CommandId.make(`kanban-settle:${itemId}:${row.revision}`),
            byOwnAgent: false,
          })
          .pipe(Effect.mapError((cause) => new KanbanError({ reason: "settle_failed", cause })));
        // The caller sees the item leave Review with its answer, not one event later.
        yield* syncs.enqueue(itemId, true);
        return yield* syncs.drainKey(itemId);
      }
      // The start failed before a thread existed.
      const now = yield* nowIso;
      const history = withHistory(yield* decodeHistory(row.history_json).pipe(storageFailed), {
        at: now,
        event: "settled",
      });
      yield* sql`
        UPDATE kanban_items
        SET settled_at = ${now}, history_json = ${encodeHistory(history)}, revision = revision + 1
        WHERE item_id = ${itemId}
      `.pipe(storageFailed);
      yield* notifyChanged;
    }),
    deleteItem: Effect.fn("KanbanService.deleteItem")(function* (itemId) {
      const row = yield* requireItem(itemId);
      const deleted = yield* sql`
        DELETE FROM kanban_items
        WHERE item_id = ${itemId} AND (state = 'todo' OR settled_at IS NOT NULL)
        RETURNING item_id
      `.pipe(storageFailed);
      if (deleted.length === 0) return yield* new KanbanError({ reason: "still_open" });
      if (row.thread_id !== null) itemByThread.delete(row.thread_id);
      yield* notifyChanged;
    }),
    saveCategory: Effect.fn("KanbanService.saveCategory")(function* (input) {
      const selection =
        input.modelSelection === null ? null : encodeModelSelection(input.modelSelection);
      yield* sql`
        INSERT INTO kanban_categories (category_id, name, prompt, model_selection_json, runtime_mode)
        VALUES (${input.id}, ${input.name}, ${input.prompt}, ${selection}, ${input.runtimeMode})
        ON CONFLICT (category_id) DO UPDATE SET
          name = excluded.name, prompt = excluded.prompt,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode
      `.pipe(storageFailed);
      yield* notifyChanged;
    }),
    deleteCategory: Effect.fn("KanbanService.deleteCategory")(function* (categoryId) {
      yield* requireCategory(categoryId);
      yield* Effect.gen(function* () {
        const [usage] = yield* sql<{ readonly items: number; readonly categories: number }>`
          SELECT
            (SELECT COUNT(*) FROM kanban_items
              WHERE category_id = ${categoryId} AND start_json IS NULL AND settled_at IS NULL
            ) AS items,
            (SELECT COUNT(*) FROM kanban_categories) AS categories
        `;
        if ((usage?.items ?? 0) > 0) return yield* new KanbanError({ reason: "category_in_use" });
        if ((usage?.categories ?? 0) <= 1)
          return yield* new KanbanError({ reason: "last_category" });
        yield* sql`DELETE FROM kanban_categories WHERE category_id = ${categoryId}`;
      }).pipe(sql.withTransaction, storageFailed);
      yield* notifyChanged;
    }),
  });
});

export const layer = Layer.effect(KanbanService, make);
