import type { ModelSelection, ServerProviderModel } from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpClient from "effect-acp/client";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "../antigravityAuthSupport.ts";
import type { AntigravityThinkingLevels } from "../AntigravityProvider.ts";
import {
  ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
  ANTIGRAVITY_PRINT_SESSION_PREFIX,
  buildAntigravityOrchestratorOptionDescriptors,
  isAntigravityPrintSessionId,
  resolveAntigravityOrchestratorSettings,
  type AntigravityAvailableModel,
} from "./AntigravityOrchestrator.ts";

const PRINT_HOME_DIR_NAME = "antigravity-print-home";
const SESSIONS_FILE_NAME = "sessions.json";
const MAX_STDERR_TAIL_CHARS = 4_096;

const SessionsMapJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeSessionsMap = Schema.decodeUnknownOption(SessionsMapJson);
const encodeSessionsMap = Schema.encodeSync(SessionsMapJson);

const PrintSettingsJson = Schema.fromJsonString(
  Schema.Struct({
    orchestrator: Schema.Struct({
      planner: Schema.optional(Schema.String),
      executor: Schema.optional(Schema.String),
    }),
  }),
);
const encodePrintSettings = Schema.encodeSync(PrintSettingsJson);

const PrintUserMessageJson = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.Literal("user"),
    message: Schema.Struct({
      role: Schema.Literal("user"),
      content: Schema.String,
    }),
  }),
);
const encodePrintUserMessage = Schema.encodeSync(PrintUserMessageJson);

const PrintUsageSchema = Schema.Struct({
  input_tokens: Schema.optional(Schema.Number),
  output_tokens: Schema.optional(Schema.Number),
  total_tokens: Schema.optional(Schema.Number),
});

const PrintToolInfoSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  parameters: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});

const PrintStreamEventSchema = Schema.Struct({
  event: Schema.String,
  conversation_id: Schema.optional(Schema.String),
  step_update: Schema.optional(
    Schema.Struct({
      conversation_id: Schema.optional(Schema.String),
      step_index: Schema.optional(Schema.Number),
      state: Schema.optional(Schema.String),
      step_type: Schema.optional(Schema.String),
      text_delta: Schema.optional(Schema.String),
      tool_name: Schema.optional(Schema.String),
      tool_info: Schema.optional(PrintToolInfoSchema),
      usage: Schema.optional(PrintUsageSchema),
    }),
  ),
  result: Schema.optional(
    Schema.Struct({
      conversation_id: Schema.optional(Schema.String),
      status: Schema.optional(Schema.String),
      response: Schema.optional(Schema.String),
      error: Schema.optional(Schema.Unknown),
      usage: Schema.optional(PrintUsageSchema),
    }),
  ),
  error: Schema.optional(Schema.Unknown),
  message: Schema.optional(Schema.String),
});

const decodePrintStreamEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(PrintStreamEventSchema),
);

const PRINT_MODES: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly description: string;
}> = [
  {
    id: "default",
    name: "Default",
    description: "Ask before edits and commands, per your permission settings.",
  },
  {
    id: "auto_edit",
    name: "Accept edits",
    description: "Approve file edits in the workspace without asking.",
  },
  {
    id: "auto",
    name: "Auto",
    description: "Automatically review and run routine actions.",
  },
  {
    id: "yolo",
    name: "Full access",
    description: "Allow commands and edits without prompts.",
  },
  {
    id: "plan",
    name: "Plan",
    description: "Plan carefully before executing a task.",
  },
];

type AcpSessionRuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];

export interface AntigravityPrintRuntimeService extends AcpSessionRuntimeService {
  readonly setOrchestratorSelection: (selection: ModelSelection) => Effect.Effect<void>;
}

export interface AntigravityPrintCatalogSnapshot {
  readonly catalogModels: ReadonlyArray<ServerProviderModel>;
  readonly availableModels: ReadonlyArray<AntigravityAvailableModel>;
  readonly thinkingLevels: AntigravityThinkingLevels;
}

export interface AntigravityPrintRuntimeInput {
  readonly executablePath: string;
  readonly executableVersion?: string | null | undefined;
  readonly profileDirectory: string;
  readonly cwd: string;
  readonly extraRoots?: ReadonlyArray<string> | undefined;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly modelSelection: ModelSelection;
  readonly resumeSessionId?: string | undefined;
  readonly getCatalog: Effect.Effect<AntigravityPrintCatalogSnapshot>;
  readonly onTermination?: AcpSessionRuntime.AcpSessionRuntimeOptions["onTermination"] | undefined;
}

function fileMtimeMs(
  fs: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<number | undefined> {
  return fs.stat(filePath).pipe(
    Effect.map((info) => info.mtime.valueOrUndefined?.getTime()),
    Effect.orElseSucceed(() => undefined),
  );
}

const syncTokenFile = Effect.fn("AntigravityPrintRuntime.syncTokenFile")(function* (
  sourcePath: string,
  targetPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceMtime = yield* fileMtimeMs(fs, sourcePath);
  if (sourceMtime === undefined) return;
  const targetMtime = yield* fileMtimeMs(fs, targetPath);
  if (targetMtime !== undefined && targetMtime > sourceMtime) return;
  if (targetMtime !== undefined && targetMtime === sourceMtime) {
    const [sourceContents, targetContents] = yield* Effect.all([
      fs.readFileString(sourcePath).pipe(Effect.orElseSucceed(() => undefined)),
      fs.readFileString(targetPath).pipe(Effect.orElseSucceed(() => undefined)),
    ]);
    if (sourceContents !== undefined && sourceContents === targetContents) return;
  }
  yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  yield* fs.copyFile(sourcePath, targetPath);
  yield* fs.chmod(targetPath, 0o600).pipe(Effect.ignore);
});

const linkIfMissing = Effect.fn("AntigravityPrintRuntime.linkIfMissing")(function* (
  sourcePath: string,
  targetPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(sourcePath).pipe(Effect.orElseSucceed(() => false)))) return;
  const existingLink = yield* fs.readLink(targetPath).pipe(Effect.option);
  if (Option.isSome(existingLink)) return;
  if (yield* fs.exists(targetPath).pipe(Effect.orElseSucceed(() => false))) return;
  yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  yield* fs.symlink(sourcePath, targetPath).pipe(Effect.ignore);
});

export const prepareAntigravityPrintHome = Effect.fn("prepareAntigravityPrintHome")(function* (
  profileDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const printHome = path.join(profileDirectory, PRINT_HOME_DIR_NAME);
  const printGeminiDir = path.join(printHome, ".gemini");
  const printCliDir = path.join(printGeminiDir, "antigravity-cli");
  const acpTokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  const printTokenPath = path.join(printCliDir, "antigravity-oauth-token");

  for (const dir of [printHome, printGeminiDir, printCliDir]) {
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  }
  yield* syncTokenFile(acpTokenPath, printTokenPath).pipe(Effect.ignore);

  for (const entry of ["AGENTS.md", "GEMINI.md", "config"] as const) {
    yield* linkIfMissing(
      path.join(profileDirectory, entry),
      path.join(printGeminiDir, entry),
    ).pipe(Effect.ignore);
  }

  return { printHome, acpTokenPath, printTokenPath };
});

const readSessionsMap = Effect.fn("AntigravityPrintRuntime.readSessionsMap")(function* (
  printHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* fs
    .readFileString(path.join(printHome, SESSIONS_FILE_NAME))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (raw === undefined) return {} as Record<string, string>;
  return { ...Option.getOrElse(decodeSessionsMap(raw), () => ({})) };
});

const saveSessionMapping = Effect.fn("AntigravityPrintRuntime.saveSessionMapping")(function* (
  printHome: string,
  t3SessionId: string,
  agyConversationId: string,
) {
  const path = yield* Path.Path;
  const current = yield* readSessionsMap(printHome);
  if (current[t3SessionId] === agyConversationId) return;
  current[t3SessionId] = agyConversationId;
  yield* writeFileStringAtomically({
    filePath: path.join(printHome, SESSIONS_FILE_NAME),
    contents: `${encodeSessionsMap(current)}\n`,
  }).pipe(Effect.ignore);
});

export function antigravityPrintModeArgs(modeId: string): ReadonlyArray<string> {
  switch (modeId) {
    case "yolo":
      return ["--dangerously-skip-permissions"];
    case "auto":
      return ["--mode", "auto"];
    case "auto_edit":
      return ["--mode", "accept-edits"];
    case "plan":
      return ["--mode", "plan"];
    default:
      return [];
  }
}

function extractPromptText(prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>): string {
  const parts: Array<string> = [];
  for (const block of prompt) {
    if (block.type === "text" && block.text.length > 0) {
      parts.push(block.text);
    } else if (
      block.type === "resource" &&
      "text" in block.resource &&
      typeof block.resource.text === "string" &&
      block.resource.text.length > 0
    ) {
      parts.push(block.resource.text);
    }
  }
  return parts.join("\n\n");
}

function toolKindForName(toolName: string): EffectAcpSchema.ToolKind {
  const lower = toolName.toLowerCase();
  if (lower.includes("command") || lower.includes("shell") || lower.includes("exec")) {
    return "execute";
  }
  if (
    lower.includes("read") ||
    lower.includes("view") ||
    lower.includes("find") ||
    lower.includes("grep") ||
    lower.includes("list") ||
    lower.includes("search")
  ) {
    return lower.includes("web") || lower.includes("url") ? "fetch" : "read";
  }
  if (
    lower.includes("edit") ||
    lower.includes("replace") ||
    lower.includes("write") ||
    lower.includes("sed") ||
    lower.includes("patch")
  ) {
    return "edit";
  }
  if (lower.includes("url") || lower.includes("fetch") || lower.includes("browser")) {
    return "fetch";
  }
  return "other";
}

function formatErrorValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Predicate.isObject(value)) {
    if (typeof value.message === "string" && value.message.trim().length > 0) {
      return value.message.trim();
    }
    if (typeof value.error === "string" && value.error.trim().length > 0) {
      return value.error.trim();
    }
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function usageTotalTokens(
  usage: { readonly input_tokens?: number | undefined; readonly output_tokens?: number | undefined; readonly total_tokens?: number | undefined } | undefined,
): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.total_tokens === "number" && Number.isFinite(usage.total_tokens)) {
    return usage.total_tokens;
  }
  const input = typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const output = typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  return input + output > 0 ? input + output : undefined;
}

function buildConfigOptions(
  selection: ModelSelection,
  catalog: AntigravityPrintCatalogSnapshot,
  modeId: string,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  const familyModels =
    catalog.catalogModels.length > 0
      ? catalog.catalogModels.map((model) => ({ value: model.slug, name: model.name }))
      : [{ value: selection.model, name: selection.model }];
  const descriptors = buildAntigravityOrchestratorOptionDescriptors({
    familyModels,
    thinkingLevels: catalog.thinkingLevels,
    availableModels: catalog.availableModels,
  });
  const selectedOptions = new Map<string, string>();
  for (const option of selection.options ?? []) {
    if (typeof option.value === "string") selectedOptions.set(option.id, option.value);
  }
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: selection.model,
      options: familyModels,
    },
    ...descriptors.map((descriptor) => ({
      id: descriptor.id,
      name: descriptor.label,
      type: "select" as const,
      currentValue: selectedOptions.get(descriptor.id) ?? ANTIGRAVITY_ORCHESTRATOR_DEFAULT_VALUE,
      options: descriptor.options.map((choice) => ({
        value: choice.id,
        name: choice.label,
      })),
    })),
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: modeId,
      options: PRINT_MODES.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
      })),
    },
  ];
}

function unsupportedRequest(method: string): EffectAcpErrors.AcpRequestError {
  return EffectAcpErrors.AcpRequestError.methodNotFound(method);
}

export const makeAntigravityPrintRuntime = Effect.fn("makeAntigravityPrintRuntime")(function* (
  input: AntigravityPrintRuntimeInput,
): Effect.fn.Return<
  AntigravityPrintRuntimeService,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;

  const eventsQueue = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
  const sessionIdRef = yield* Ref.make<string | undefined>(undefined);
  const agyConversationIdRef = yield* Ref.make<string | undefined>(undefined);
  const modeIdRef = yield* Ref.make<string>("default");
  const modelSelectionRef = yield* Ref.make<ModelSelection>(input.modelSelection);
  const activeChildRef = yield* Ref.make<ChildProcessSpawner.ChildProcessHandle | undefined>(
    undefined,
  );
  const cancelledRef = yield* Ref.make<boolean>(false);
  const sessionUpdateHandlerRef = yield* Ref.make<
    ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void, EffectAcpErrors.AcpError>) | undefined
  >(undefined);

  const initializeResult: EffectAcpSchema.InitializeResponse = {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: {
        image: false,
        audio: false,
        embeddedContext: false,
      },
      sessionCapabilities: {
        resume: {},
      },
    },
    agentInfo: {
      name: "Antigravity Print Orchestrator",
      title: "Google Antigravity (Orchestrator)",
      version: input.executableVersion ?? "unknown",
    },
  };

  const makeStartResult = Effect.fn("AntigravityPrintRuntime.makeStartResult")(function* (
    sessionId: string,
  ): Effect.fn.Return<AcpSessionRuntime.AcpSessionRuntimeStartResult> {
    const selection = yield* Ref.get(modelSelectionRef);
    const modeId = yield* Ref.get(modeIdRef);
    const catalog = yield* input.getCatalog;
    return {
      sessionId,
      initializeResult,
      sessionSetupResult: {
        sessionId,
        configOptions: buildConfigOptions(selection, catalog, modeId),
        modes: {
          currentModeId: modeId,
          availableModes: [...PRINT_MODES],
        },
        ...(catalog.availableModels.length > 0
          ? {
              models: {
                currentModelId: selection.model,
                availableModels: catalog.availableModels.map((model) => ({
                  modelId: model.modelId,
                  name: model.name,
                })),
              },
            }
          : {}),
      },
      modelConfigId: "model",
      acceptsHttpMcpServers: false,
    };
  });

  const openFreshSession = Effect.gen(function* () {
    const id = `${ANTIGRAVITY_PRINT_SESSION_PREFIX}${yield* random.uuidV4()}`;
    yield* Ref.set(sessionIdRef, id);
    yield* Ref.set(agyConversationIdRef, undefined);
    return yield* makeStartResult(id);
  });

  const openResumedSession = Effect.fn("AntigravityPrintRuntime.openResumedSession")(function* (
    resumeId: string,
  ) {
    if (!isAntigravityPrintSessionId(resumeId)) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Antigravity session '${resumeId}' is not a print-mode Orchestrator session.`,
      );
    }
    const { printHome } = yield* prepareAntigravityPrintHome(input.profileDirectory).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Could not prepare Antigravity print-mode profile directory.",
            cause,
          }),
      ),
    );
    const sessions = yield* readSessionsMap(printHome).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const mapped = sessions[resumeId];
    if (!mapped) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Antigravity print-mode session '${resumeId}' has no saved conversation ID.`,
      );
    }
    yield* Ref.set(sessionIdRef, resumeId);
    yield* Ref.set(agyConversationIdRef, mapped);
    return yield* makeStartResult(resumeId);
  });

  const emitUpdate = (
    sessionId: string,
    update: EffectAcpSchema.SessionUpdate,
  ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
    Ref.get(sessionUpdateHandlerRef).pipe(
      Effect.flatMap((handler) =>
        handler === undefined ? Effect.void : handler({ sessionId, update }),
      ),
    );

  const noopHandler = <H>(_handler: H): Effect.Effect<void> => Effect.void;

  return {
    setOrchestratorSelection: (selection) => Ref.set(modelSelectionRef, selection),
    handleRequestPermission: noopHandler as EffectAcpClient.AcpClient["Service"]["handleRequestPermission"],
    handleElicitation: noopHandler as EffectAcpClient.AcpClient["Service"]["handleElicitation"],
    handleMcpConnect: noopHandler as EffectAcpClient.AcpClient["Service"]["handleMcpConnect"],
    handleMcpMessage: noopHandler as EffectAcpClient.AcpClient["Service"]["handleMcpMessage"],
    handleMcpDisconnect: noopHandler as EffectAcpClient.AcpClient["Service"]["handleMcpDisconnect"],
    handleMcpNotification: noopHandler as EffectAcpClient.AcpClient["Service"]["handleMcpNotification"],
    handleReadTextFile: noopHandler as EffectAcpClient.AcpClient["Service"]["handleReadTextFile"],
    handleWriteTextFile: noopHandler as EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"],
    handleCreateTerminal: noopHandler as EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"],
    handleTerminalOutput: noopHandler as EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"],
    handleTerminalWaitForExit: noopHandler as EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"],
    handleTerminalKill: noopHandler as EffectAcpClient.AcpClient["Service"]["handleTerminalKill"],
    handleTerminalRelease: noopHandler as EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"],
    handleSessionUpdate: (handler) => Ref.set(sessionUpdateHandlerRef, handler),
    handleElicitationComplete: noopHandler as EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"],
    handleUnknownExtRequest: noopHandler as EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"],
    handleUnknownExtNotification: noopHandler as EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"],
    handleExtRequest: noopHandler as EffectAcpClient.AcpClient["Service"]["handleExtRequest"],
    handleExtNotification: noopHandler as EffectAcpClient.AcpClient["Service"]["handleExtNotification"],
    initialize: () => Effect.succeed(initializeResult),
    start: () =>
      input.resumeSessionId !== undefined
        ? openResumedSession(input.resumeSessionId)
        : openFreshSession,
    getEvents: () => Stream.fromQueue(eventsQueue),
    drainEvents: Effect.void,
    getModeState: Ref.get(modeIdRef).pipe(
      Effect.map((currentModeId) => ({
        currentModeId,
        availableModes: [...PRINT_MODES],
      })),
    ),
    getConfigOptions: Effect.gen(function* () {
      const selection = yield* Ref.get(modelSelectionRef);
      const catalog = yield* input.getCatalog;
      const modeId = yield* Ref.get(modeIdRef);
      return buildConfigOptions(selection, catalog, modeId);
    }),
    configOptionChanges: Stream.empty,
    newSession: () => openFreshSession,
    loadSession: (sessionId) => openResumedSession(sessionId),
    resumeSession: (sessionId) => openResumedSession(sessionId),
    forkSession: () => Effect.fail(unsupportedRequest("session/fork")),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.fail(unsupportedRequest("providers/list")),
    setProvider: () => Effect.fail(unsupportedRequest("providers/set")),
    disableProvider: () => Effect.fail(unsupportedRequest("providers/disable")),
    logout: Effect.fail(unsupportedRequest("auth/logout")),
    setMode: (modeId) =>
      Ref.set(modeIdRef, modeId).pipe(Effect.as({})),
    setSessionModel: (modelId) =>
      Ref.update(modelSelectionRef, (selection) => ({
        ...selection,
        model: modelId,
      })).pipe(Effect.as({})),
    setConfigOption: Effect.fn("AntigravityPrintRuntime.setConfigOption")(function* (
      configId,
      value,
    ) {
      if (configId === "model" && typeof value === "string") {
        yield* Ref.update(modelSelectionRef, (selection) => ({
          ...selection,
          model: value,
        }));
      } else if (configId === "mode" && typeof value === "string") {
        yield* Ref.set(modeIdRef, value);
      } else {
        yield* Ref.update(modelSelectionRef, (selection) => ({
          ...selection,
          options: [
            ...(selection.options ?? []).filter((option) => option.id !== configId),
            { id: configId, value },
          ],
        }));
      }
      const selection = yield* Ref.get(modelSelectionRef);
      const catalog = yield* input.getCatalog;
      const modeId = yield* Ref.get(modeIdRef);
      return {
        configOptions: buildConfigOptions(selection, catalog, modeId),
      };
    }),
    setModel: (model) =>
      Ref.update(modelSelectionRef, (selection) => ({
        ...selection,
        model,
      })),
    request: (method) => Effect.fail(unsupportedRequest(method)),
    notify: () => Effect.void,
    cancel: Effect.gen(function* () {
      yield* Ref.set(cancelledRef, true);
      const child = yield* Ref.get(activeChildRef);
      if (child !== undefined) {
        yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
      }
    }),
    prompt: Effect.fn("AntigravityPrintRuntime.prompt")(function* (payload, promptOptions) {
      const promptText = extractPromptText(payload.prompt);
      if (promptText.trim().length === 0) {
        if (promptOptions?.dispatched !== undefined) {
          yield* Deferred.succeed(promptOptions.dispatched, undefined);
        }
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          "A turn requires text or supported attachments.",
        );
      }

      const activeSessionId =
        (yield* Ref.get(sessionIdRef)) ??
        `${ANTIGRAVITY_PRINT_SESSION_PREFIX}${yield* random.uuidV4()}`;
      yield* Ref.set(sessionIdRef, activeSessionId);
      yield* Ref.set(cancelledRef, false);

      const { printHome, acpTokenPath, printTokenPath } = yield* prepareAntigravityPrintHome(
        input.profileDirectory,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpTransportError({
              detail: "Could not prepare Antigravity print-mode profile directory.",
              cause,
            }),
        ),
      );

      const selection = yield* Ref.get(modelSelectionRef);
      const catalog = yield* input.getCatalog;
      const modeId = yield* Ref.get(modeIdRef);
      const existingConversationId = yield* Ref.get(agyConversationIdRef);
      const resolvedSettings = resolveAntigravityOrchestratorSettings({
        modelSelection: selection,
        catalogModels: catalog.catalogModels,
        availableModels: catalog.availableModels,
        thinkingLevels: catalog.thinkingLevels,
      });

      const caBundlePath = yield* resolveAntigravityCaBundle(hostPlatform, input.baseEnv).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const env = antigravityUsageEnvironment(hostPlatform, input.baseEnv, printHome, caBundlePath);
      const args: Array<string> = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        resolvedSettings.modelFlag,
      ];
      if (Object.keys(resolvedSettings.orchestrator).length > 0) {
        args.push("--settings", encodePrintSettings({ orchestrator: resolvedSettings.orchestrator }));
      }
      if (existingConversationId !== undefined) {
        args.push("--resume", existingConversationId);
      }
      for (const extraRoot of input.extraRoots ?? []) {
        args.push("--add-dir", extraRoot);
      }
      args.push(...antigravityPrintModeArgs(modeId));

      const resolvedCommand = yield* resolveSpawnCommand(input.executablePath, args, { env }).pipe(
        Effect.provideService(HostProcess.Platform, hostPlatform),
      );

      let emittedAssistantText = false;
      const activeToolCalls = new Set<string>();
      let failureMessage: string | undefined;
      let stderrTail = "";

      const exitCode = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner
            .spawn(
              ChildProcess.make(resolvedCommand.command, resolvedCommand.args, {
                cwd: input.cwd,
                env,
                extendEnv: false,
                shell: resolvedCommand.shell,
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new EffectAcpErrors.AcpTransportError({
                    detail: "Failed to start Antigravity print mode.",
                    cause,
                  }),
              ),
            );
          yield* Ref.set(activeChildRef, child);
          yield* Effect.addFinalizer(() =>
            Ref.set(activeChildRef, undefined).pipe(
              Effect.andThen(syncTokenFile(printTokenPath, acpTokenPath).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.ignore,
              )),
            ),
          );

          if (promptOptions?.dispatched !== undefined) {
            yield* Deferred.succeed(promptOptions.dispatched, undefined);
          }

          const inputLine = `${encodePrintUserMessage({
            event: "user",
            message: { role: "user", content: promptText },
          })}\n`;

          const writeStdin = Stream.make(inputLine).pipe(
            Stream.encodeText,
            Stream.run(child.stdin),
            Effect.ignore,
          );

          const readStderr = child.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                stderrTail = `${stderrTail}${chunk}`.slice(-MAX_STDERR_TAIL_CHARS);
              }),
            ),
            Effect.ignore,
          );

          const handleEventLine = Effect.fn("AntigravityPrintRuntime.handleEventLine")(function* (
            line: string,
          ) {
              const trimmed = line.trim();
              if (!trimmed) return;
              const decoded = decodePrintStreamEvent(trimmed);
              if (Option.isNone(decoded)) return;
              const event = decoded.value;

              const conversationId =
                event.conversation_id ??
                event.step_update?.conversation_id ??
                event.result?.conversation_id;
              if (conversationId && conversationId.trim().length > 0) {
                yield* Ref.set(agyConversationIdRef, conversationId);
                yield* saveSessionMapping(printHome, activeSessionId, conversationId).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path),
                );
              }

              if (event.event === "step_update" && event.step_update !== undefined) {
                const step = event.step_update;
                if (
                  step.step_type === "agent_response" &&
                  typeof step.text_delta === "string" &&
                  step.text_delta.length > 0
                ) {
                  emittedAssistantText = true;
                  yield* emitUpdate(activeSessionId, {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: step.text_delta },
                  });
                } else if (step.step_type === "tool") {
                  const toolCallId = `print-step-${step.step_index ?? 0}`;
                  const toolName = step.tool_name ?? step.tool_info?.name ?? "Tool";
                  const kind = toolKindForName(toolName);
                  if (step.state === "ACTIVE") {
                    activeToolCalls.add(toolCallId);
                    yield* emitUpdate(activeSessionId, {
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: toolName,
                      kind,
                      status: "in_progress",
                      ...(step.tool_info?.parameters === undefined
                        ? {}
                        : { rawInput: step.tool_info.parameters }),
                    });
                  } else if (step.state === "DONE" || step.state === "ERROR") {
                    const status = step.state === "ERROR" ? "failed" : "completed";
                    const rawOutput =
                      step.tool_info?.output !== undefined
                        ? step.tool_info.output
                        : step.tool_info?.error;
                    if (!activeToolCalls.has(toolCallId)) {
                      activeToolCalls.add(toolCallId);
                      yield* emitUpdate(activeSessionId, {
                        sessionUpdate: "tool_call",
                        toolCallId,
                        title: toolName,
                        kind,
                        status,
                        ...(step.tool_info?.parameters === undefined
                          ? {}
                          : { rawInput: step.tool_info.parameters }),
                        ...(rawOutput === undefined ? {} : { rawOutput }),
                      });
                    } else {
                      yield* emitUpdate(activeSessionId, {
                        sessionUpdate: "tool_call_update",
                        toolCallId,
                        status,
                        ...(rawOutput === undefined ? {} : { rawOutput }),
                      });
                    }
                  }
                }
                const used = usageTotalTokens(step.usage);
                if (used !== undefined) {
                  yield* emitUpdate(activeSessionId, {
                    sessionUpdate: "usage_update",
                    used,
                    size: 0,
                  });
                }
              } else if (event.event === "result" && event.result !== undefined) {
                if (
                  !emittedAssistantText &&
                  typeof event.result.response === "string" &&
                  event.result.response.length > 0
                ) {
                  emittedAssistantText = true;
                  yield* emitUpdate(activeSessionId, {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: event.result.response },
                  });
                }
                const used = usageTotalTokens(event.result.usage);
                if (used !== undefined) {
                  yield* emitUpdate(activeSessionId, {
                    sessionUpdate: "usage_update",
                    used,
                    size: 0,
                  });
                }
                if (event.result.status !== undefined && event.result.status !== "SUCCESS") {
                  failureMessage =
                    formatErrorValue(event.result.error) ??
                    `Antigravity print mode returned status '${event.result.status}'.`;
                }
              } else if (event.event === "error") {
                failureMessage =
                  formatErrorValue(event.error) ??
                  formatErrorValue(event.message) ??
                  "Antigravity print mode reported an error.";
              }
            });

          const readStdout = child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach(handleEventLine),
            Effect.ignore,
          );

          yield* Effect.all([writeStdin, readStdout, readStderr], {
            concurrency: "unbounded",
          });
          return yield* child.exitCode.pipe(
            Effect.catch((cause) =>
              Ref.get(cancelledRef).pipe(
                Effect.flatMap((cancelled) =>
                  cancelled
                    ? Effect.succeed(0)
                    : Effect.fail(
                        new EffectAcpErrors.AcpTransportError({
                          detail: "Antigravity print mode terminated unexpectedly.",
                          cause,
                        }),
                      ),
                ),
              ),
            ),
          );
        }),
      );

      if (yield* Ref.get(cancelledRef)) {
        return { stopReason: "cancelled" as const };
      }

      if (failureMessage !== undefined || Number(exitCode) !== 0) {
        const tail = stderrTail.trim();
        const detail =
          failureMessage ??
          (tail.length > 0
            ? `Antigravity print mode failed (exit ${Number(exitCode)}): ${tail}`
            : `Antigravity print mode exited with code ${Number(exitCode)}.`);
        return yield* new EffectAcpErrors.AcpTransportError({
          detail,
          cause: undefined,
        });
      }

      return { stopReason: "end_turn" as const };
    }),
  } satisfies AntigravityPrintRuntimeService;
});
