import { useAtomValue } from "@effect/atom-react";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { TraitsPicker } from "../chat/TraitsPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export function KanbanField({
  label,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}

/** Saves when the user leaves the field, so a keystroke is not a write. */
export function DraftTextarea({
  value,
  onCommit,
  ...props
}: {
  readonly id: string;
  readonly rows: number;
  readonly value: string;
  readonly disabled: boolean;
  readonly onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Textarea
      {...props}
      value={draft ?? value}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={() => {
        setDraft(null);
        if (draft !== null && draft !== value) onCommit(draft);
      }}
    />
  );
}

/** A model, or null to follow `fallback` (the category's) and then the project's default. */
export function KanbanModelField({
  environmentId,
  project,
  value,
  fallback = null,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly value: ModelSelection | null;
  readonly fallback?: ModelSelection | null;
  readonly disabled: boolean;
  readonly onChange: (next: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const managedPolicy = useManagedPolicy(environmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, settings, project?.id ?? null);
  const shown =
    value ??
    fallback ??
    scheduledTaskDefaultModel({ settings, providers, managedPolicy }, project) ??
    null;
  if (shown === null) return null;
  const entry = instanceEntries.find(({ instanceId }) => instanceId === shown.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    shown.instanceId,
    shown.model,
    { keepHiddenSelection: true },
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        disabled={disabled}
        activeInstanceId={shown.instanceId}
        model={shown.model}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={modelOptions}
        isComposerOwned={false}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        settingLabel={gt`Model`}
        {...(value === null
          ? {
              triggerLabel:
                project === null
                  ? gt`Default of each project`
                  : gt`Default: ${{ model: modelName(modelOptions.get(shown.instanceId), shown.model) }}`,
            }
          : {})}
        onInstanceModelChange={(instanceId, model) =>
          onChange(createModelSelection(instanceId, model))
        }
      />
      {value !== null && entry ? (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models}
          model={value.model}
          modelOptions={value.options ?? []}
          allowPromptInjectedEffort={false}
          includePlanAgent={selectsPlanAgent(value.options)}
          disabled={disabled}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(value.instanceId, value.model, options))
          }
        />
      ) : null}
      {value !== null ? (
        <Button size="sm" variant="ghost-muted" disabled={disabled} onClick={() => onChange(null)}>
          {gt`Use default`}
        </Button>
      ) : null}
    </div>
  );
}

const modelName = (
  options: ReadonlyArray<{ readonly slug: string; readonly name: string }> | undefined,
  model: string,
) => options?.find(({ slug }) => slug === model)?.name ?? model;

/** The name the pickers show for a model, for an item that already has its own. */
export function KanbanModelName({
  environmentId,
  selection,
}: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  return <span dir="auto">{modelName(provider?.models, selection.model)}</span>;
}

const DEFAULT_MODE = "default";

export function KanbanRuntimeModeField({
  id,
  environmentId,
  value,
  disabled,
  onChange,
}: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly value: RuntimeMode | null;
  readonly disabled: boolean;
  readonly onChange: (next: RuntimeMode | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const managedPolicy = useManagedPolicy(environmentId);
  const choice: RuntimeMode | typeof DEFAULT_MODE = value ?? DEFAULT_MODE;
  const defaultLabel = gt({ context: "permission mode an item follows" })`Default`;
  return (
    <Select
      value={choice}
      disabled={disabled}
      onValueChange={(next) => onChange(next === DEFAULT_MODE ? null : next)}
    >
      <SelectTrigger id={id} size="sm">
        <SelectValue>
          {value === null ? defaultLabel : messages(runtimeModeConfig[value].label)}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={DEFAULT_MODE}>{defaultLabel}</SelectItem>
        {runtimeModeOptions.map((mode) => (
          <SelectItem
            key={mode}
            value={mode}
            disabled={managedRuntimeModeDenial(managedPolicy, mode) !== undefined}
          >
            {messages(runtimeModeConfig[mode].label)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
