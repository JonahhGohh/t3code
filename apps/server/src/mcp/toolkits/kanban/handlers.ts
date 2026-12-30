import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { KanbanError } from "@t3tools/contracts/kanban";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Kanban from "../../../kanban/KanbanService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  modelCatalogSwitchedByOptions,
  requireAdvertisedModel,
  validateModelOptions,
  withWorkspaceModels,
} from "../../OrchestratorMcpService.ts";
import { type Caller, readCaller, resolveProjectId, unavailable } from "../../threadAccess.ts";
import { KanbanToolkit } from "./tools.ts";

const toFailure = (error: KanbanError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "storage_failed" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

/** An item starts with nobody there to correct it, so a wrong model fails now and not overnight. */
const checkModel = Effect.fn("KanbanToolkit.checkModel")(function* (
  { caller, limits }: Caller,
  projectId: ProjectId,
  selection: ModelSelection,
) {
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const provider = withWorkspaceModels(
    yield* registry.getProviders,
    Option.getOrUndefined(project)?.workspaceRoot,
  ).find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: `Provider ${selection.instanceId} was not found.`,
    });
  }
  yield* refuseAgentModePick({
    callerRuntimeMode: limits.runtimeMode,
    picked: selection.options,
    descriptors: providerOptionDescriptors(provider),
    held:
      caller?.modelSelection.instanceId === selection.instanceId
        ? caller.modelSelection.options
        : undefined,
  });
  const switched = modelCatalogSwitchedByOptions(provider, selection.model, selection.options);
  if (switched === undefined) yield* requireAdvertisedModel(provider, selection.model);
  const options = yield* validateModelOptions(
    provider,
    selection.model,
    selection.options,
    switched,
  );
  return options === undefined ? selection : { ...selection, options };
});

export const layer = McpToolAccess.toLayer(KanbanToolkit, {
  list_kanban_categories: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const kanban = yield* Kanban.KanbanService;
      const categories = yield* kanban.listCategories().pipe(Effect.mapError(toFailure));
      return { categories: categories.map(({ id, name, prompt }) => ({ id, name, prompt })) };
    }),
  ),
  add_kanban_item: McpToolAccess.startsThreads(
    // Items run in Build mode, so a thread in Plan mode may not add one.
    ({ runtimeMode }: Tool.Parameters<typeof KanbanToolkit.tools.add_kanban_item>) => ({
      runtimeMode,
      interactionMode: "default",
    }),
    (input, modes) =>
      Effect.gen(function* () {
        const kanban = yield* Kanban.KanbanService;
        const context = yield* readCaller();
        const projectId = yield* resolveProjectId(context, input.projectId);
        const item = yield* kanban
          .addItem({
            title: input.title,
            requirements: input.requirements,
            projectId,
            categoryId: input.categoryId,
            baseRef: input.baseRef ?? null,
            pullRequest: input.pullRequest ?? null,
            modelSelection:
              input.modelSelection === undefined
                ? null
                : yield* checkModel(context, projectId, input.modelSelection),
            runtimeMode: input.runtimeMode ?? null,
            runtimeModeCeiling: modes.runtimeMode,
            sourceThreadId: context.caller?.id ?? null,
          })
          .pipe(Effect.mapError(toFailure));
        return {
          itemId: item.id,
          state: item.state,
          message:
            item.state === "todo"
              ? "Added to To do on the Kanban page."
              : "Play is on, so the item already started.",
        };
      }),
    // An item starts long after its caller, with nothing to carry the link.
    { refused: "add kanban items in this environment" },
  ),
});
