import type {
  ModelSelection,
  ProviderOptionChoice,
  SelectProviderOptionDescriptor,
  ServerProviderModel,
} from "@t3tools/contracts";
import type {
  ProviderSelectionTransitionInput,
  ProviderSelectionTransitionPlan,
} from "@t3tools/provider-core/server/selectionTransition";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";

import type { AntigravityThinkingLevels } from "../AntigravityProvider.ts";

export const ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID = "orchestrator_planner";
export const ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID = "orchestrator_planner_effort";
export const ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID = "orchestrator_executor";
export const ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID = "orchestrator_executor_effort";

export const ANTIGRAVITY_ORCHESTRATOR_OPTION_IDS = [
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID,
] as const;

export const ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE = "default";
export const ANTIGRAVITY_PRINT_SESSION_PREFIX = "agy-print:";

const ORCHESTRATOR_OPTION_ID_SET: ReadonlySet<string> = new Set(ANTIGRAVITY_ORCHESTRATOR_OPTION_IDS);

const EFFORT_RANK_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const DISPLAY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_DISPLAY_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

const EFFORT_OPTION_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

const EFFORT_NAME_SUFFIXES: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const MODEL_EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/i;
const ORCHESTRATOR_MODEL_SLUG_RE = /^gemini-pro-orchestrator(?:$|-)/i;

export interface AntigravityAvailableModel {
  readonly modelId: string;
  readonly name: string;
}

export function isAntigravityOrchestratorModel(slug: string): boolean {
  return ORCHESTRATOR_MODEL_SLUG_RE.test(slug.trim());
}

export function isAntigravityPrintSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === "string" && sessionId.startsWith(ANTIGRAVITY_PRINT_SESSION_PREFIX);
}

function getSelectedOptionString(
  selection: ModelSelection | null | undefined,
  optionId: string,
): string | undefined {
  const entry = selection?.options?.find((candidate) => candidate.id === optionId);
  if (!entry || typeof entry.value !== "string") return undefined;
  const trimmed = entry.value.trim();
  return trimmed.length > 0 && trimmed !== ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE
    ? trimmed
    : undefined;
}

export function hasCustomAntigravityOrchestratorOptions(
  selection: ModelSelection | null | undefined,
): boolean {
  if (!selection || !isAntigravityOrchestratorModel(selection.model)) return false;
  return (selection.options ?? []).some(
    (option) =>
      ORCHESTRATOR_OPTION_ID_SET.has(option.id) &&
      typeof option.value === "string" &&
      option.value.trim().length > 0 &&
      option.value.trim() !== ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
  );
}

export function antigravitySelectionTransition(
  input: ProviderSelectionTransitionInput,
): ProviderSelectionTransitionPlan {
  if (
    hasCustomAntigravityOrchestratorOptions(input.current) !==
    hasCustomAntigravityOrchestratorOptions(input.target)
  ) {
    return { type: "restart_session" };
  }
  return acpSelectionTransition(input);
}

function collectAvailableEffortIds(
  thinkingLevels: AntigravityThinkingLevels,
  availableModels?: ReadonlyArray<AntigravityAvailableModel>,
): ReadonlyArray<string> {
  const observed = new Set<string>();
  for (const config of thinkingLevels.values()) {
    if (!config) continue;
    for (const entry of config.options) {
      if ("value" in entry) {
        const value = entry.value.trim().toLowerCase();
        if (value) observed.add(value);
      } else {
        for (const nested of entry.options) {
          const value = nested.value.trim().toLowerCase();
          if (value) observed.add(value);
        }
      }
    }
  }
  for (const model of availableModels ?? []) {
    const match = MODEL_EFFORT_SUFFIX_RE.exec(model.modelId.trim());
    if (match?.[1]) observed.add(match[1].toLowerCase());
  }
  const ordered = DISPLAY_EFFORT_ORDER.filter((effort) => observed.has(effort));
  return ordered.length > 0 ? ordered : DEFAULT_DISPLAY_EFFORTS;
}

function effortLabel(effort: string): string {
  return EFFORT_OPTION_LABELS[effort] ?? `${effort.slice(0, 1).toUpperCase()}${effort.slice(1)}`;
}

function effortNameSuffix(effort: string): string {
  return EFFORT_NAME_SUFFIXES[effort] ?? `${effort.slice(0, 1).toUpperCase()}${effort.slice(1)}`;
}

function effortRank(effort: string): number {
  const idx = EFFORT_RANK_ORDER.indexOf(effort as (typeof EFFORT_RANK_ORDER)[number]);
  return idx === -1 ? -1 : idx;
}

function defaultChoice(): ProviderOptionChoice {
  return {
    id: ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
    label: "Default",
    isDefault: true,
  };
}

export function buildAntigravityOrchestratorOptionDescriptors(input: {
  readonly familyModels: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly thinkingLevels: AntigravityThinkingLevels;
  readonly availableModels?: ReadonlyArray<AntigravityAvailableModel> | undefined;
}): ReadonlyArray<SelectProviderOptionDescriptor> {
  const seen = new Set<string>();
  const familyChoices: Array<ProviderOptionChoice> = [defaultChoice()];
  for (const entry of input.familyModels) {
    const id = entry.value.trim();
    if (!id || seen.has(id) || isAntigravityOrchestratorModel(id)) continue;
    seen.add(id);
    familyChoices.push({
      id,
      label: entry.name.trim() || id,
    });
  }
  const effortChoices: ReadonlyArray<ProviderOptionChoice> = [
    defaultChoice(),
    ...collectAvailableEffortIds(input.thinkingLevels, input.availableModels).map((effort) => ({
      id: effort,
      label: effortLabel(effort),
    })),
  ];

  return [
    {
      id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
      label: "Planner",
      type: "select",
      options: familyChoices,
      currentValue: ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
    },
    {
      id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID,
      label: "Planner Effort",
      type: "select",
      options: effortChoices,
      currentValue: ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
    },
    {
      id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID,
      label: "Executor",
      type: "select",
      options: familyChoices,
      currentValue: ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
    },
    {
      id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID,
      label: "Executor Effort",
      type: "select",
      options: effortChoices,
      currentValue: ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
    },
  ];
}

function resolveModelFlag(
  modelSlug: string,
  catalogModels: ReadonlyArray<ServerProviderModel>,
): string {
  const match = catalogModels.find((model) => model.slug === modelSlug);
  if (match?.name.trim()) return match.name.trim();
  if (modelSlug === "gemini-pro-orchestrator-neon") return "Orchestrator (Neon)";
  if (modelSlug === "gemini-pro-orchestrator") return "Orchestrator (Carbon)";
  return modelSlug;
}

function inferPlannerFamily(
  orchestratorSlug: string,
  catalogModels: ReadonlyArray<ServerProviderModel>,
  availableModels?: ReadonlyArray<AntigravityAvailableModel>,
): string | undefined {
  const candidates: Array<string> = [];
  const seen = new Set<string>();
  const addCandidate = (slug: string) => {
    const trimmed = slug.trim();
    if (!trimmed || seen.has(trimmed) || isAntigravityOrchestratorModel(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  for (const model of catalogModels) {
    addCandidate(model.slug);
  }
  for (const model of availableModels ?? []) {
    addCandidate(model.modelId.replace(MODEL_EFFORT_SUFFIX_RE, ""));
  }
  const lowerSlug = orchestratorSlug.toLowerCase();
  const preferredToken = lowerSlug.includes("neon")
    ? "neon"
    : lowerSlug.includes("argon")
      ? "argon"
      : "carbon";
  return (
    candidates.find((slug) => slug.toLowerCase().includes(preferredToken)) ??
    candidates.find((slug) => slug.toLowerCase().includes("gemini")) ??
    candidates[0]
  );
}

function inferExecutorFamily(
  plannerFamily: string | undefined,
  catalogModels: ReadonlyArray<ServerProviderModel>,
  availableModels?: ReadonlyArray<AntigravityAvailableModel>,
): string | undefined {
  const candidates: Array<string> = [];
  const seen = new Set<string>();
  const addCandidate = (slug: string) => {
    const trimmed = slug.trim();
    if (!trimmed || seen.has(trimmed) || isAntigravityOrchestratorModel(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  for (const model of catalogModels) {
    addCandidate(model.slug);
  }
  for (const model of availableModels ?? []) {
    addCandidate(model.modelId.replace(MODEL_EFFORT_SUFFIX_RE, ""));
  }
  return candidates.find((slug) => slug.toLowerCase().includes("helium")) ?? plannerFamily;
}

function findFamilyDisplayName(
  family: string,
  catalogModels: ReadonlyArray<ServerProviderModel>,
  modelSelection: ModelSelection,
): string {
  const catalogMatch = catalogModels.find((model) => model.slug === family);
  if (catalogMatch?.name.trim()) return catalogMatch.name.trim();
  const orchestratorModel = catalogModels.find((model) => model.slug === modelSelection.model);
  for (const descriptor of orchestratorModel?.capabilities?.optionDescriptors ?? []) {
    if (descriptor.type !== "select") continue;
    const choice = descriptor.options.find((option) => option.id === family);
    if (choice?.label.trim()) return choice.label.trim();
  }
  return family;
}

function resolveConcreteModelLabel(input: {
  readonly family: string;
  readonly effort: string | undefined;
  readonly catalogModels: ReadonlyArray<ServerProviderModel>;
  readonly modelSelection: ModelSelection;
  readonly availableModels?: ReadonlyArray<AntigravityAvailableModel> | undefined;
  readonly thinkingLevels?: AntigravityThinkingLevels | undefined;
}): string {
  const targetEffort = (
    input.effort ??
    input.thinkingLevels?.get(input.family)?.currentValue ??
    "high"
  )
    .trim()
    .toLowerCase();
  const available = input.availableModels ?? [];
  const prefix = `${input.family.toLowerCase()}-`;
  const exactId = `${input.family.toLowerCase()}-${targetEffort}`;

  const exactMatch = available.find((model) => model.modelId.toLowerCase() === exactId);
  if (exactMatch?.name.trim()) return exactMatch.name.trim();

  const variants = available.flatMap((model) => {
    const lowerId = model.modelId.toLowerCase();
    if (!lowerId.startsWith(prefix)) return [];
    const match = MODEL_EFFORT_SUFFIX_RE.exec(lowerId);
    if (!match?.[1]) return [];
    const effort = match[1].toLowerCase();
    return [{ model, effort, rank: effortRank(effort) }];
  });

  if (variants.length > 0) {
    const targetRank = effortRank(targetEffort);
    if (targetRank >= 0) {
      const belowOrEqual = variants
        .filter((variant) => variant.rank >= 0 && variant.rank <= targetRank)
        .toSorted((left, right) => right.rank - left.rank);
      if (belowOrEqual[0]?.model.name.trim()) return belowOrEqual[0].model.name.trim();
      const above = variants
        .filter((variant) => variant.rank > targetRank)
        .toSorted((left, right) => left.rank - right.rank);
      if (above[0]?.model.name.trim()) return above[0].model.name.trim();
    }
    if (variants[0]?.model.name.trim()) return variants[0].model.name.trim();
  }

  const familyExact = available.find(
    (model) => model.modelId.toLowerCase() === input.family.toLowerCase(),
  );
  if (familyExact?.name.trim()) return familyExact.name.trim();

  const displayName = findFamilyDisplayName(input.family, input.catalogModels, input.modelSelection);
  return `${displayName} (${effortNameSuffix(targetEffort)})`;
}

export function resolveAntigravityOrchestratorSettings(input: {
  readonly modelSelection: ModelSelection;
  readonly catalogModels: ReadonlyArray<ServerProviderModel>;
  readonly availableModels?: ReadonlyArray<AntigravityAvailableModel> | undefined;
  readonly thinkingLevels?: AntigravityThinkingLevels | undefined;
}): {
  readonly modelFlag: string;
  readonly orchestrator: {
    readonly planner?: string;
    readonly executor?: string;
  };
} {
  const modelFlag = resolveModelFlag(input.modelSelection.model, input.catalogModels);
  const explicitPlanner = getSelectedOptionString(
    input.modelSelection,
    ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
  );
  const explicitPlannerEffort = getSelectedOptionString(
    input.modelSelection,
    ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID,
  );
  const explicitExecutor = getSelectedOptionString(
    input.modelSelection,
    ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID,
  );
  const explicitExecutorEffort = getSelectedOptionString(
    input.modelSelection,
    ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID,
  );

  const plannerFamily =
    explicitPlanner ??
    inferPlannerFamily(input.modelSelection.model, input.catalogModels, input.availableModels);
  const executorFamily =
    explicitExecutor ??
    inferExecutorFamily(plannerFamily, input.catalogModels, input.availableModels);

  const orchestrator: { planner?: string; executor?: string } = {};
  if ((explicitPlanner !== undefined || explicitPlannerEffort !== undefined) && plannerFamily) {
    orchestrator.planner = resolveConcreteModelLabel({
      family: plannerFamily,
      effort: explicitPlannerEffort,
      catalogModels: input.catalogModels,
      modelSelection: input.modelSelection,
      availableModels: input.availableModels,
      thinkingLevels: input.thinkingLevels,
    });
  }
  if ((explicitExecutor !== undefined || explicitExecutorEffort !== undefined) && executorFamily) {
    orchestrator.executor = resolveConcreteModelLabel({
      family: executorFamily,
      effort: explicitExecutorEffort,
      catalogModels: input.catalogModels,
      modelSelection: input.modelSelection,
      availableModels: input.availableModels,
      thinkingLevels: input.thinkingLevels,
    });
  }

  return { modelFlag, orchestrator };
}
