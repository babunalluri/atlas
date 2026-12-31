import { useMemo } from "react";
import { Link } from "@/i18n/navigation";

import { Label } from "@/components/ui/Field";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import type { CredentialSummary } from "@/lib/api/admin";
import type { WorkspaceLLM } from "@/lib/api/llms";
import {
  ALLOWED_MODELS,
  isWorkspaceModel,
  MODEL_PROVIDER_LABELS,
  modelProvidersWithCredentials,
  providerForModel,
  type ModelId,
  type ModelProvider,
} from "@/lib/api/types";

export function ModelSelect({
  id,
  label = "Model",
  value,
  onChange,
  credentials,
  workspaceModels = [],
}: {
  id: string;
  label?: string;
  value: ModelId;
  onChange: (model: ModelId) => void;
  credentials: CredentialSummary[];
  /** Models from the LLMs page; listed first. */
  workspaceModels?: WorkspaceLLM[];
}) {
  const availableProviders = useMemo(
    () => modelProvidersWithCredentials(credentials),
    [credentials],
  );

  const availableModels = useMemo(
    () =>
      ALLOWED_MODELS.filter((model) =>
        availableProviders.has(model.provider),
      ),
    [availableProviders],
  );

  const selected = ALLOWED_MODELS.find((model) => model.id === value);
  const selectedProvider = providerForModel(value);
  const selectedMissingCredential =
    Boolean(selected) && !availableProviders.has(selectedProvider);

  const selectedWorkspace = isWorkspaceModel(value)
    ? workspaceModels.find((model) => model.modelId === value)
    : undefined;

  const options = useMemo(() => {
    const workspaceRows = workspaceModels
      .filter((model) => model.active || model.modelId === value)
      .map((model) => ({
        value: model.modelId,
        label: `${model.nickname} · ${model.providerLabel} ${model.modelName}${
          model.isDefault ? " (default)" : ""
        }${model.active ? "" : " (turned off)"}`,
      }));
    if (isWorkspaceModel(value) && !workspaceRows.some((row) => row.value === value)) {
      workspaceRows.unshift({ value, label: "Unknown workspace model" });
    }
    const rows = [
      ...workspaceRows,
      ...availableModels.map((model) => ({
        value: model.id as string,
        label: model.label,
      })),
    ];
    if (
      selectedMissingCredential &&
      selected &&
      !rows.some((row) => row.value === selected.id)
    ) {
      rows.unshift({
        value: selected.id,
        label: `${selected.label} (missing ${MODEL_PROVIDER_LABELS[selectedProvider]} credential)`,
      });
    }
    return rows;
  }, [
    availableModels,
    workspaceModels,
    value,
    selected,
    selectedMissingCredential,
    selectedProvider,
  ]);

  const allProviderLabels = (
    Object.keys(MODEL_PROVIDER_LABELS) as ModelProvider[]
  ).map((provider) => MODEL_PROVIDER_LABELS[provider]);

  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <SearchableSelect
        id={id}
        value={value}
        onChange={(next) => onChange(next as ModelId)}
        options={options}
        placeholder="Search models…"
        emptyMessage="No matching models"
      />
      {selectedMissingCredential ? (
        <p className="mt-1 text-xs text-amber">
          No {MODEL_PROVIDER_LABELS[selectedProvider]} credential for this
          model.{" "}
          <Link
            href="/admin/credentials"
            className="font-semibold text-teal hover:underline"
          >
            Add a credential
          </Link>
        </p>
      ) : null}
      {selectedWorkspace && !selectedWorkspace.active ? (
        <p className="mt-1 text-xs text-amber">
          This workspace model is turned off. Pick another or turn it on in{" "}
          <Link href="/admin/llms" className="font-semibold text-teal hover:underline">
            LLMs
          </Link>
          .
        </p>
      ) : null}
      {availableModels.length === 0 && workspaceModels.length === 0 ? (
        <p className="mt-1 text-xs text-slate-muted">
          Add a credential for {allProviderLabels.join("/")} in{" "}
          <Link
            href="/admin/credentials"
            className="font-semibold text-teal hover:underline"
          >
            Credentials
          </Link>{" "}
          {selectedMissingCredential
            ? "to unlock other models"
            : "to choose a model"}
          , or add your own in{" "}
          <Link href="/admin/llms" className="font-semibold text-teal hover:underline">
            LLMs
          </Link>
          .
        </p>
      ) : null}
    </div>
  );
}
