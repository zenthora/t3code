import { describe, expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type ServerProviderModel,
} from "@t3tools/contracts";

import {
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_OPTION_IDS,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
  ANTIGRAVITY_PRINT_SESSION_PREFIX,
  antigravitySelectionTransition,
  buildAntigravityOrchestratorOptionDescriptors,
  hasCustomAntigravityOrchestratorOptions,
  isAntigravityOrchestratorModel,
  isAntigravityPrintSessionId,
  resolveAntigravityOrchestratorSettings,
} from "./AntigravityOrchestrator.ts";
import { AntigravityProviderCapabilities } from "./AntigravityConfig.ts";
import type { AntigravityThinkingLevels } from "../AntigravityProvider.ts";

const instanceId = ProviderInstanceId.make("antigravity");

const familyModels = [
  { value: "gemini-4-neon", name: "Gemini Neon" },
  { value: "gemini-4-carbon", name: "Gemini Carbon" },
  { value: "gemini-helium", name: "Gemini Helium" },
  { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
] as const;

const availableModels = [
  { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
  { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
  { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
] as const;

const thinkingLevels: AntigravityThinkingLevels = new Map([
  [
    "gemini-4-neon",
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
  ],
  [
    "claude-opus-5-5",
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ],
]);

const catalogModels: ReadonlyArray<ServerProviderModel> = familyModels.map((entry) => ({
  slug: entry.value,
  name: entry.name,
  isCustom: false,
  capabilities: {
    optionDescriptors: isAntigravityOrchestratorModel(entry.value)
      ? buildAntigravityOrchestratorOptionDescriptors({
          familyModels,
          thinkingLevels,
          availableModels,
        })
      : [],
  },
}));

describe("AntigravityOrchestrator", () => {
  it("detects orchestrator model slugs and print session ids", () => {
    expect(isAntigravityOrchestratorModel("gemini-pro-orchestrator")).toBe(true);
    expect(isAntigravityOrchestratorModel("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isAntigravityOrchestratorModel("gemini-pro-orchestrator-argon")).toBe(true);
    expect(isAntigravityOrchestratorModel("gemini-4-neon")).toBe(false);
    expect(isAntigravityOrchestratorModel("claude-opus-5-5")).toBe(false);

    expect(isAntigravityPrintSessionId(`${ANTIGRAVITY_PRINT_SESSION_PREFIX}abc`)).toBe(true);
    expect(isAntigravityPrintSessionId("session-123")).toBe(false);
    expect(isAntigravityPrintSessionId(undefined)).toBe(false);
  });

  it("builds the four select descriptors without role collisions or orchestrator recursion", () => {
    const descriptors = buildAntigravityOrchestratorOptionDescriptors({
      familyModels,
      thinkingLevels,
      availableModels,
    });
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([
      ...ANTIGRAVITY_ORCHESTRATOR_OPTION_IDS,
    ]);
    for (const descriptor of descriptors) {
      expect(descriptor.type).toBe("select");
      expect(descriptor.currentValue).toBe("default");
      expect(descriptor.role).toBeUndefined();
      expect(descriptor.options[0]).toEqual({
        id: "default",
        label: "Default",
        isDefault: true,
      });
    }
    const plannerIds = descriptors[0]!.options.map((option) => option.id);
    expect(plannerIds).toContain("gemini-4-neon");
    expect(plannerIds).toContain("claude-opus-5-5");
    expect(plannerIds).not.toContain("gemini-pro-orchestrator-neon");
    expect(plannerIds).not.toContain("gemini-pro-orchestrator");
    expect(descriptors[1]!.options.map((option) => option.id)).toEqual([
      "default",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it("detects custom orchestrator options and restarts on ACP/print transitions", () => {
    const defaultOrch: ModelSelection = {
      instanceId,
      model: "gemini-pro-orchestrator-neon",
      options: [
        { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID, value: "default" },
        { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID, value: "default" },
      ],
    };
    const customOrch: ModelSelection = {
      instanceId,
      model: "gemini-pro-orchestrator-neon",
      options: [{ id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID, value: "xhigh" }],
    };
    const regularModel: ModelSelection = {
      instanceId,
      model: "gemini-4-neon",
      options: [{ id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID, value: "gemini-4-carbon" }],
    };

    expect(hasCustomAntigravityOrchestratorOptions(defaultOrch)).toBe(false);
    expect(hasCustomAntigravityOrchestratorOptions(customOrch)).toBe(true);
    expect(hasCustomAntigravityOrchestratorOptions(regularModel)).toBe(false);

    const caps: OrchestrationV2ProviderCapabilities = AntigravityProviderCapabilities;
    expect(
      antigravitySelectionTransition({
        current: defaultOrch,
        target: customOrch,
        sessionCapabilities: caps,
      }),
    ).toEqual({ type: "restart_session" });
    expect(
      antigravitySelectionTransition({
        current: customOrch,
        target: regularModel,
        sessionCapabilities: caps,
      }),
    ).toEqual({ type: "restart_session" });
    expect(
      antigravitySelectionTransition({
        current: customOrch,
        target: {
          ...customOrch,
          options: [{ id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID, value: "gemini-4-neon" }],
        },
        sessionCapabilities: caps,
      }),
    ).toEqual({ type: "apply_on_next_turn" });
  });

  it("resolves exact matches, nearest effort fallback, inferred families, Claude, and cold cache", () => {
    const exact = resolveAntigravityOrchestratorSettings({
      modelSelection: {
        instanceId,
        model: "gemini-pro-orchestrator-neon",
        options: [
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID, value: "gemini-4-neon" },
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID, value: "xhigh" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID, value: "gemini-helium" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID, value: "low" },
        ],
      },
      catalogModels,
      availableModels,
      thinkingLevels,
    });
    expect(exact).toEqual({
      modelFlag: "Orchestrator (Neon)",
      orchestrator: {
        planner: "Gemini Neon (XHigh)",
        executor: "Gemini Helium (Low)",
      },
    });

    // Nearest effort fallback (xhigh requested on Claude Opus 5.5 -> High; medium on Helium -> Low)
    const nearest = resolveAntigravityOrchestratorSettings({
      modelSelection: {
        instanceId,
        model: "gemini-pro-orchestrator-neon",
        options: [
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID, value: "claude-opus-5-5" },
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID, value: "xhigh" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID, value: "gemini-helium" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID, value: "medium" },
        ],
      },
      catalogModels,
      availableModels,
      thinkingLevels,
    });
    expect(nearest.orchestrator).toEqual({
      planner: "Claude Opus 5.5 (High)",
      executor: "Gemini Helium (Low)",
    });

    // Inferred families when only efforts are selected
    const inferred = resolveAntigravityOrchestratorSettings({
      modelSelection: {
        instanceId,
        model: "gemini-pro-orchestrator-neon",
        options: [
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID, value: "xhigh" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID, value: "high" },
        ],
      },
      catalogModels,
      availableModels,
      thinkingLevels,
    });
    expect(inferred.orchestrator).toEqual({
      planner: "Gemini Neon (XHigh)",
      executor: "Gemini Helium (High)",
    });

    // Cold-cache fallback when availableModels is empty
    const coldCache = resolveAntigravityOrchestratorSettings({
      modelSelection: {
        instanceId,
        model: "gemini-pro-orchestrator-neon",
        options: [
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID, value: "gemini-4-neon" },
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID, value: "xhigh" },
        ],
      },
      catalogModels,
      availableModels: [],
      thinkingLevels,
    });
    expect(coldCache).toEqual({
      modelFlag: "Orchestrator (Neon)",
      orchestrator: {
        planner: "Gemini Neon (XHigh)",
      },
    });
  });
});
