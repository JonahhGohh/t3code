import { KanbanCategoryId, KanbanItemId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { KanbanCategory, KanbanItem, KanbanRequirements } from "@t3tools/contracts/kanban";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Kanban from "../../../kanban/KanbanService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ListKanbanCategoriesTool = Tool.make("list_kanban_categories", {
  description:
    "List kanban categories. The agent that does an item gets its category's `prompt` before the requirements.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({
    categories: Schema.Array(
      Schema.Struct({
        id: KanbanCategory.fields.id,
        name: KanbanCategory.fields.name,
        prompt: KanbanCategory.fields.prompt,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    Kanban.KanbanService,
  ],
})
  .annotate(Tool.Title, "List kanban categories")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const AddKanbanItemTool = Tool.make("add_kanban_item", {
  description:
    "Add work to the user's kanban, only when they ask. It waits in To do until they press Play; a new agent then does it in its own thread and worktree. Don't start it yourself. First reply with a numbered list of every requirement and decision from this thread, also what not to do, and wait for their OK, unless they say not to ask. If the thread was summarized, read it from the start with `t3_thread_read` before you write the list. Pick `categoryId` from `list_kanban_categories`; ask if none fits. One call per item.",
  parameters: Schema.Struct({
    title: KanbanItem.fields.title,
    requirements: KanbanRequirements.annotate({
      description:
        "The goal, then the approved numbered list word for word, then files. The agent does not see this thread.",
    }),
    categoryId: KanbanCategoryId,
    projectId: Schema.optional(
      ProjectId.annotate({ description: "Default: this thread's project." }),
    ),
    baseRef: Schema.optional(
      KanbanItem.fields.baseRef.members[0].annotate({
        description: "Start branch. Default: the latest default branch.",
      }),
    ),
    pullRequest: Schema.optional(
      KanbanItem.fields.pullRequest.members[0].annotate({
        description: "URL or number, for work on that PR's own branch.",
      }),
    ),
    modelSelection: Schema.optional(
      OrchestratorMcpModelSelection.annotate({ description: "Only if the user names a model." }),
    ),
    runtimeMode: Schema.optional(
      RuntimeMode.annotate({ description: "Only if the user names one. Cannot exceed yours." }),
    ),
  }),
  success: Schema.Struct({
    itemId: KanbanItemId,
    state: KanbanItem.fields.state,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    Kanban.KanbanService,
    ProjectService.ProjectService,
    ProviderRegistry.ProviderRegistry,
  ],
})
  .annotate(Tool.Title, "Add a kanban item")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const KanbanToolkit = Toolkit.make(ListKanbanCategoriesTool, AddKanbanItemTool);
