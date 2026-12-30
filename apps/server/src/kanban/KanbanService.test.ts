import { assert, describe, it } from "@effect/vitest";
import {
  KanbanCategoryId,
  type KanbanItemId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { GitPreparePullRequestThreadResult } from "@t3tools/contracts/git";
import type { KanbanError, KanbanItemStatus } from "@t3tools/contracts/kanban";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  makeTurnItem,
  runEvent,
  TEST_MODEL_SELECTION,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makeStubLaunchResult } from "../../testkit/ScheduledTaskHarness.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import reportKanbanRequirements from "../persistence/ForkMigrations/2_KanbanRequirementsReport.ts";
import { runForkMigrations } from "../persistence/forkMigrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Kanban from "./KanbanService.ts";

const projectId = ProjectId.make("project:kanban");
const now = DateTime.makeUnsafe("2026-09-09T12:00:00.000Z");
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: TEST_MODEL_SELECTION,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const preparedPullRequest = {
  worktreePath: "/worktrees/pr",
  branch: "pr-branch",
} as GitPreparePullRequestThreadResult;

const firstRunId = (threadId: ThreadId) => RunId.make(`${threadId}:run:1`);

const providerFailure = (
  fields: Partial<OrchestrationV2ProviderFailure>,
): OrchestrationV2ProviderFailure => ({
  class: "unknown",
  message: "Provider failed",
  code: null,
  retryable: null,
  ...fields,
});

type RunStatus = OrchestrationV2Run["status"];
/** What a provider failure, a Stop or a request adds to the shell of a real thread. */
type ShellChange = Partial<OrchestrationV2ThreadShell>;

/** SQLite and the services answer without real time, so yielding lets the queue do all it can. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 500 }));

const makeHarness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const failLaunchOf = new Set<string>();
  /** A launch that stops before it makes a thread, as when the server exits. */
  const stallLaunchOf = new Set<string>();
  const deletedBranches = new Set<string>();
  const shellChanges = new Map<ThreadId, ShellChange>();
  let eventCount = 0;

  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    name: "kanban",
    databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) => ({
        ...real,
        getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
      })),
    ),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) => ({
        ...real,
        isScratchProject: () => Effect.succeed(false),
      })),
    ),
    Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (real) => ({
        ...real,
        resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        resolveDefaultBranchName: () => Effect.succeed("main"),
      })),
    ),
    Layer.effect(
      GitWorkflow.GitWorkflowService,
      Effect.map(GitWorkflow.GitWorkflowService, (real) => ({
        ...real,
        preparePullRequestThread: () => Effect.succeed(preparedPullRequest),
      })),
    ),
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) => ({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.map((shell) =>
                shell === null ? null : { ...shell, ...shellChanges.get(threadId) },
              ),
            ),
      })),
    ),
    Layer.effect(
      ThreadLaunch.ThreadLaunchService,
      Effect.gen(function* () {
        const real = yield* ThreadLaunch.ThreadLaunchService;
        const eventSink = yield* EventSink.EventSinkV2;
        return {
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          checkWorktreeBase: ({ workspaceStrategy: strategy }) =>
            strategy.type === "worktree" && deletedBranches.has(strategy.baseRef)
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: project.title,
                    workspaceRoot: project.workspaceRoot,
                    baseRef: strategy.baseRef,
                  }),
                )
              : Effect.void,
          launch: Effect.fnUntraced(function* (input: ThreadLaunch.ThreadLaunchInput) {
            launched.push(input);
            if (failLaunchOf.has(input.title)) return yield* Effect.die(new Error("No worktree"));
            if (stallLaunchOf.has(input.title)) return yield* Effect.never;
            const threadId = input.threadId ?? ThreadId.make("missing");
            const thread = makeThread(threadId, now, {
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              ...(input.kanbanItemId === undefined ? {} : { kanbanItemId: input.kanbanItemId }),
            });
            const run = makeRun(threadId, firstRunId(threadId), now, { status: "running" });
            yield* Effect.orDie(
              eventSink.write({
                events: [
                  threadCreatedEvent(`created:${threadId}`, thread),
                  runEvent(`run-created:${threadId}`, "run.created", run),
                ],
              }),
            );
            return makeStubLaunchResult(threadId, input);
          }),
        };
      }),
    ),
  );
  const context = yield* Layer.build(overrides.pipe(Layer.provideMerge(base)));
  const eventSink = Context.get(context, EventSink.EventSinkV2);

  const start = Effect.fnUntraced(function* (scope: Scope.Scope) {
    const built = yield* Layer.buildWithScope(
      Layer.fresh(Kanban.layer).pipe(Layer.provide(Layer.succeedContext(context))),
      scope,
    );
    yield* flush;
    return Context.get(built, Kanban.KanbanService);
  });
  const kanban = yield* start(yield* Effect.scope);

  const add = (title: string, input: Partial<Kanban.KanbanAddItemInput> = {}) =>
    kanban
      .addItem({
        title,
        requirements: `Do ${title}`,
        projectId,
        categoryId: KanbanCategoryId.make("implement-feature"),
        baseRef: null,
        pullRequest: null,
        modelSelection: null,
        runtimeMode: null,
        runtimeModeCeiling: null,
        sourceThreadId: null,
        ...input,
      })
      .pipe(
        Effect.map(({ id }) => id),
        Effect.tap(() => flush),
      );
  const play = (playing: boolean, limit?: number) =>
    kanban
      .configure({ playing, ...(limit === undefined ? {} : { limit }) })
      .pipe(Effect.andThen(flush));
  const board = kanban.subscribe().pipe(Stream.runHead, Effect.map(Option.getOrThrow));
  /** "title state status" of every open item. */
  const items = board.pipe(
    Effect.map((value) =>
      value.items.map((item) => [item.title, item.state, item.status].join(" ")).toSorted(),
    ),
  );
  const quiet = TestClock.adjust("5 seconds").pipe(Effect.andThen(flush));
  const change = Effect.fnUntraced(function* (
    itemId: KanbanItemId,
    status: RunStatus,
    options: {
      readonly ordinal?: number;
      readonly shell?: ShellChange;
      readonly failure?: OrchestrationV2ProviderFailure;
    } = {},
  ) {
    const threadId = ThreadId.make(itemId);
    const ordinal = options.ordinal ?? 1;
    shellChanges.set(threadId, options.shell ?? {});
    const run = makeRun(
      threadId,
      ordinal === 1 ? firstRunId(threadId) : RunId.make(`${threadId}:run:${ordinal}`),
      now,
      { status, ordinal, completedAt: status === "running" ? null : now },
    );
    const event = `change:${++eventCount}`;
    const { failure } = options;
    yield* eventSink.write({
      events: [
        ...(failure === undefined
          ? []
          : [
              turnItemUpdatedEvent(
                `${event}:error`,
                makeTurnItem(threadId, TurnItemId.make(event), now, {
                  type: "error",
                  runId: run.id,
                  status: "failed",
                  failure,
                }),
              ),
            ]),
        runEvent(event, "run.updated", run),
      ],
    });
    yield* flush;
  });
  const finish = (itemId: KanbanItemId, ordinal = 1) =>
    change(itemId, "completed", { ordinal }).pipe(Effect.andThen(quiet));

  return {
    kanban,
    start,
    add,
    play,
    board,
    items,
    quiet,
    change,
    finish,
    launched,
    threads: Context.get(context, ThreadManagement.ThreadManagementService),
    failLaunchOf,
    stallLaunchOf,
    deletedBranches,
  };
});

const refusal = (effect: Effect.Effect<void, KanbanError>) =>
  effect.pipe(
    Effect.flip,
    Effect.orDie,
    Effect.map(({ reason }) => reason),
  );

type Harness = Effect.Success<typeof makeHarness>;
/** What the board's own calls and a written event can fail with. */
type Failure =
  | KanbanError
  | Effect.Error<ReturnType<Harness["change"]>>
  | Effect.Error<ReturnType<Harness["threads"]["getThreadShell"]>>;

const test = (
  name: string,
  run: (harness: Effect.Success<typeof makeHarness>) => Effect.Effect<void, Failure, Scope.Scope>,
) =>
  it.effect(name, () =>
    Effect.flatMap(makeHarness, run).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

describe("KanbanService", () => {
  test("starts items in order up to the limit, then turns Play off", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a");
      const second = yield* h.add("b");
      const third = yield* h.add("c");
      yield* h.kanban.moveItem({ itemId: third, beforeItemId: second });
      assert.deepStrictEqual(h.launched, []);

      yield* h.play(true, 2);
      assert.deepStrictEqual(yield* h.items, [
        "a in_progress working",
        "b todo ",
        "c in_progress working",
      ]);

      yield* h.finish(first);
      assert.deepStrictEqual(yield* h.items, [
        "a review finished",
        "b in_progress working",
        "c in_progress working",
      ]);
      assert.deepStrictEqual(
        h.launched.map(({ title }) => title),
        ["a", "c", "b"],
      );

      yield* h.finish(second);
      assert.isTrue((yield* h.board).playing);
      yield* h.finish(third);
      assert.isFalse((yield* h.board).playing);
    }));

  test("gives the thread its own worktree and only the visible prompt", (h) =>
    Effect.gen(function* () {
      yield* h.add("a", { sourceThreadId: ThreadId.make("source") });
      yield* h.add("b", { pullRequest: "https://github.com/o/r/pull/1" });
      yield* h.play(true, 2);
      const [a, b] = h.launched;
      assert.deepStrictEqual(a?.workspaceStrategy, {
        type: "worktree",
        baseRef: "origin/main",
        startFromOrigin: true,
      });
      assert.deepStrictEqual(b?.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: "/worktrees/pr",
        branch: "pr-branch",
      });
      const itemId = (yield* h.board).items.find(({ title }) => title === "a")!.id;
      const item = yield* h.kanban.getItem(itemId);
      assert.strictEqual(a?.initialMessage?.text, item.start?.prompt);
      assert.include(item.start?.prompt, "Do a");
    }));

  test("pause lets the running item finish and starts nothing", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a");
      yield* h.add("b");
      yield* h.play(true, 1);
      yield* h.play(false);
      yield* h.finish(first);
      assert.deepStrictEqual(yield* h.items, ["a review finished", "b todo "]);
      yield* h.play(true);
      assert.deepStrictEqual(yield* h.items, ["a review finished", "b in_progress working"]);
    }));

  const request = (kind: "user_input" | "command"): ShellChange => ({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind,
      createdAt: now,
    },
  });
  it.effect.each([
    ["question", "waiting", request("user_input")],
    ["approval", "waiting", request("command")],
    ["stopped", "interrupted", { latestRunStopRequested: true }],
    ["failed", "failed", {}],
  ] satisfies ReadonlyArray<readonly [KanbanItemStatus, RunStatus, ShellChange]>)(
    "moves a %s item to Review and gives its slot to the next",
    ([status, runStatus, shell]) =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const first = yield* h.add("a");
        yield* h.add("b");
        yield* h.play(true, 1);
        yield* h.change(first, runStatus, { shell });
        yield* h.quiet;
        assert.deepStrictEqual(yield* h.items, [`a review ${status}`, "b in_progress working"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  test("keeps the slot when a queued message starts the next run", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a");
      yield* h.add("b");
      yield* h.play(true, 1);
      yield* h.change(first, "completed");
      yield* TestClock.adjust("4 seconds");
      yield* h.change(first, "running", { ordinal: 2 });
      yield* h.quiet;
      assert.deepStrictEqual(yield* h.items, ["a in_progress working", "b todo "]);
    }));

  test("a prompted item in Review works without a slot", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a");
      yield* h.add("b");
      yield* h.play(true, 1);
      yield* h.finish(first);
      yield* h.change(first, "running", { ordinal: 2 });
      assert.deepStrictEqual(yield* h.items, ["a review working", "b in_progress working"]);
      yield* h.add("c");
      yield* h.finish(first, 2);
      assert.deepStrictEqual(yield* h.items, [
        "a review finished",
        "b in_progress working",
        "c todo ",
      ]);
    }));

  test("a usage limit holds the queue and resumes the same thread", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a");
      yield* h.add("b");
      yield* h.play(true, 2);
      yield* h.add("c");
      const resetAt = "2026-09-09T17:00:00.000Z";
      yield* h.change(first, "failed", {
        failure: providerFailure({ class: "usage_limit", resetAt }),
      });
      const shell = yield* h.threads.getThreadShell(ThreadId.make(first));
      assert.deepInclude(shell?.limitRecovery, { autoResume: true });
      const [second] = (yield* h.board).items.filter(({ title }) => title === "b");
      yield* h.finish(second!.id);
      assert.deepStrictEqual(yield* h.items, [
        "a in_progress usage_limit",
        "b review finished",
        "c todo ",
      ]);
      yield* h.change(first, "running", { ordinal: 2 });
      assert.deepStrictEqual(yield* h.items, [
        "a in_progress working",
        "b review finished",
        "c in_progress working",
      ]);
    }));

  test("a usage limit that already ended frees the slot", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a");
      yield* h.add("b");
      yield* h.play(true, 1);
      yield* h.change(first, "failed", {
        failure: providerFailure({ class: "usage_limit", resetAt: DateTime.formatIso(now) }),
      });
      yield* h.quiet;
      assert.deepStrictEqual(yield* h.items, ["a review failed", "b in_progress working"]);
    }));

  test("an item never gets more access than its source, unless the user edits it", (h) =>
    Effect.gen(function* () {
      const category = (yield* h.kanban.listCategories())[0]!;
      yield* h.kanban.saveCategory({ ...category, runtimeMode: "full-access" });
      yield* h.add("a", { runtimeModeCeiling: "approval-required" });
      const edited = yield* h.add("b", { runtimeModeCeiling: "approval-required" });
      yield* h.kanban.updateItem({ itemId: edited, runtimeMode: "full-access" });
      yield* h.play(true, 2);
      assert.deepStrictEqual(
        h.launched.map(({ runtimeMode }) => runtimeMode),
        ["approval-required", "full-access"],
      );
    }));

  test("an item that cannot start goes to Review and the next one starts", (h) =>
    Effect.gen(function* () {
      h.failLaunchOf.add("a");
      const first = yield* h.add("a");
      yield* h.add("b");
      yield* h.play(true, 1);
      assert.deepStrictEqual(yield* h.items, ["a review failed", "b in_progress working"]);
      assert.strictEqual((yield* h.kanban.getItem(first)).error, "No worktree");
      yield* h.kanban.settleItem(first);
      assert.strictEqual((yield* h.board).pastCount, 1);
    }));

  test("an item whose start branch was deleted fails instead of using another branch", (h) =>
    Effect.gen(function* () {
      const item = yield* h.add("a", { baseRef: "origin/feature" });
      h.deletedBranches.add("origin/feature");
      yield* h.play(true, 1);
      assert.deepStrictEqual(h.launched, []);
      const { status, threadId, error } = yield* h.kanban.getItem(item);
      assert.deepStrictEqual([status, threadId], ["failed", null]);
      assert.include(error, "origin/feature");
    }));

  it.effect("a restart keeps Play on and starts a cut-off item again with the same thread", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.add("a");
      h.stallLaunchOf.add("b");
      const cutOff = yield* h.add("b");
      yield* h.play(true, 2);
      yield* h.add("c");
      h.stallLaunchOf.clear();

      const restarted = yield* h.start(yield* Effect.scope);
      yield* flush;
      const board = Option.getOrThrow(yield* Stream.runHead(restarted.subscribe()));
      assert.isTrue(board.playing);
      assert.deepStrictEqual(yield* h.items, [
        "a in_progress working",
        "b in_progress working",
        "c todo ",
      ]);
      assert.deepStrictEqual(
        h.launched.map(({ title }) => title),
        ["a", "b", "b"],
      );
      assert.strictEqual(h.launched[1]?.commandId, h.launched[2]?.commandId);
      assert.strictEqual(h.launched[2]?.threadId, ThreadId.make(cutOff));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  test("settling moves an item to the past, and a new message brings it back", (h) =>
    Effect.gen(function* () {
      const first = yield* h.add("a 100% done");
      yield* h.play(true, 1);
      assert.strictEqual(yield* refusal(h.kanban.settleItem(first)), "still_working");
      yield* h.finish(first);
      assert.strictEqual(yield* refusal(h.kanban.deleteItem(first)), "still_open");
      yield* h.kanban.settleItem(first);
      assert.deepStrictEqual(yield* h.items, []);
      assert.strictEqual((yield* h.kanban.listPast({ query: "100% done" })).items.length, 1);
      assert.strictEqual((yield* h.kanban.listPast({ query: "100_" })).items.length, 0);

      yield* h.change(first, "running", {
        ordinal: 2,
        shell: { settledOverride: "active", settledAt: null },
      });
      assert.deepStrictEqual(yield* h.items, ["a 100% done review working"]);
      assert.deepStrictEqual(
        (yield* h.kanban.getItem(first)).history.map(({ event }) => event),
        ["created", "started", "finished", "settled", "reopened"],
      );
      yield* h.finish(first, 2);
      yield* h.kanban.settleItem(first);
      yield* h.kanban.deleteItem(first);
      assert.strictEqual((yield* h.board).pastCount, 0);
    }));

  test("pages past items without a gap or a repeat", (h) =>
    Effect.gen(function* () {
      h.failLaunchOf.add("a");
      for (let index = 0; index < 60; index++) yield* h.add("a");
      yield* h.play(true, 20);
      for (const item of (yield* h.board).items) yield* h.kanban.settleItem(item.id);
      const first = yield* h.kanban.listPast({});
      const second = yield* h.kanban.listPast({ cursor: first.nextCursor! });
      assert.strictEqual(second.nextCursor, null);
      assert.strictEqual(new Set([...first.items, ...second.items].map(({ id }) => id)).size, 60);
    }));

  it.effect("keeps its migrations out of the history that upstream checks", () =>
    Effect.gen(function* () {
      const { kanban } = yield* makeHarness;
      const sql = yield* SqlClient.SqlClient;
      const categories = (yield* kanban.listCategories()).length;
      yield* kanban.deleteCategory(KanbanCategoryId.make("implement-feature"));
      yield* runForkMigrations;
      assert.strictEqual((yield* kanban.listCategories()).length, categories - 1);
      const recorded = yield* sql`SELECT name FROM effect_sql_migrations WHERE name = 'Kanban'`;
      assert.deepStrictEqual(recorded, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("the new starter prompt replaces only an unedited one", () =>
    Effect.gen(function* () {
      yield* makeHarness;
      const sql = yield* SqlClient.SqlClient;
      const readPrompt = sql<{ readonly prompt: string }>`
        SELECT prompt FROM kanban_categories WHERE category_id = 'implement-feature'
      `.pipe(Effect.map(([row]) => row?.prompt ?? ""));
      assert.include(yield* readPrompt, "End with the numbered requirements.");
      yield* sql`UPDATE kanban_categories SET prompt = 'Mine' WHERE category_id = 'implement-feature'`;
      yield* reportKanbanRequirements;
      assert.strictEqual(yield* readPrompt, "Mine");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
