import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ModelSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
  ANTIGRAVITY_PRINT_SESSION_PREFIX,
  type AntigravityAvailableModel,
} from "./AntigravityOrchestrator.ts";
import {
  antigravityPrintModeArgs,
  makeAntigravityPrintRuntime,
} from "./AntigravityPrintRuntime.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const instanceId = ProviderInstanceId.make("antigravity");

const catalogModels: ReadonlyArray<ServerProviderModel> = [
  { slug: "gemini-4-neon", name: "Gemini Neon", isCustom: false, capabilities: null },
  { slug: "gemini-helium", name: "Gemini Helium", isCustom: false, capabilities: null },
  {
    slug: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    isCustom: false,
    capabilities: null,
  },
];

const availableModels: ReadonlyArray<AntigravityAvailableModel> = [
  { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
  { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
  { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
];

const modelSelection: ModelSelection = {
  instanceId,
  model: "gemini-pro-orchestrator-neon",
  options: [
    { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID, value: "gemini-4-neon" },
    { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION_ID, value: "xhigh" },
    { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID, value: "gemini-helium" },
    { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION_ID, value: "low" },
  ],
};

const writeMockAgyScript = Effect.fn("writeMockAgyScript")(function* (
  dir: string,
  body: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scriptPath = path.join(dir, "mock-agy.mjs");
  yield* fs.writeFileString(scriptPath, `#!/usr/bin/env node\n${body}\n`);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

describe("AntigravityPrintRuntime", () => {
  it("maps runtime mode ids to agy print flags", () => {
    expect(antigravityPrintModeArgs("yolo")).toEqual(["--dangerously-skip-permissions"]);
    expect(antigravityPrintModeArgs("auto")).toEqual(["--mode", "auto"]);
    expect(antigravityPrintModeArgs("auto_edit")).toEqual(["--mode", "accept-edits"]);
    expect(antigravityPrintModeArgs("plan")).toEqual(["--mode", "plan"]);
    expect(antigravityPrintModeArgs("default")).toEqual([]);
  });

  describe("mock agy print-mode execution", () => {
    it.live("streams NDJSON events, persists session id, and resumes with updated settings", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hostEnv = yield* HostProcess.Environment;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-print-test-" });
          const profileDir = path.join(dir, "profile");
          const cwd = path.join(dir, "workspace");
          const argsLog = path.join(dir, "args.ndjson");
          yield* fs.makeDirectory(path.join(profileDir, "antigravity-acp"), { recursive: true });
          yield* fs.makeDirectory(cwd, { recursive: true });
          yield* fs.writeFileString(
            path.join(profileDir, "antigravity-acp", "antigravity-oauth-token"),
            '{"token":"initial"}',
          );

          const scriptPath = yield* writeMockAgyScript(
            dir,
            `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, stdin, home: process.env.HOME }) + "\\n");
const tokenPath = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");
if (fs.existsSync(tokenPath)) {
  fs.writeFileSync(tokenPath, JSON.stringify({ token: "refreshed" }));
}
console.log(JSON.stringify({ event: "init", conversation_id: "conv-123" }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "echo hi" } } } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { output: "hi" } } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello " } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "world", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-123", status: "SUCCESS", response: "Hello world", usage: { total_tokens: 15 } } }));
`,
          );

          const updates = yield* Ref.make<ReadonlyArray<EffectAcpSchema.SessionNotification>>([]);
          const runtime = yield* makeAntigravityPrintRuntime({
            executablePath: scriptPath,
            executableVersion: "1.6.1",
            profileDirectory: profileDir,
            cwd,
            baseEnv: { PATH: hostEnv.PATH },
            modelSelection,
            getCatalog: Effect.succeed({
              catalogModels,
              availableModels,
              thinkingLevels: new Map(),
            }),
          });
          yield* runtime.handleSessionUpdate((notification) =>
            Ref.update(updates, (list) => [...list, notification]),
          );
          const started = yield* runtime.start();
          expect(started.sessionId.startsWith(ANTIGRAVITY_PRINT_SESSION_PREFIX)).toBe(true);
          yield* runtime.setMode("auto_edit");

          const response = yield* runtime.prompt({
            prompt: [{ type: "text", text: "Do work" }],
          });
          expect(response.stopReason).toBe("end_turn");

          const recorded = yield* Ref.get(updates);
          expect(recorded.some((n) => n.update.sessionUpdate === "tool_call")).toBe(true);
          expect(recorded.some((n) => n.update.sessionUpdate === "tool_call_update")).toBe(true);
          expect(recorded.some((n) => n.update.sessionUpdate === "agent_message_chunk")).toBe(true);
          expect(recorded.some((n) => n.update.sessionUpdate === "usage_update")).toBe(true);

          // Token refresh propagated back
          const syncedToken = yield* fs.readFileString(
            path.join(profileDir, "antigravity-acp", "antigravity-oauth-token"),
          );
          expect(syncedToken).toContain("refreshed");

          // Second runtime resumes the persisted session with updated settings
          const runtime2 = yield* makeAntigravityPrintRuntime({
            executablePath: scriptPath,
            executableVersion: "1.6.1",
            profileDirectory: profileDir,
            cwd,
            baseEnv: { PATH: hostEnv.PATH },
            modelSelection,
            resumeSessionId: started.sessionId,
            getCatalog: Effect.succeed({
              catalogModels,
              availableModels,
              thinkingLevels: new Map(),
            }),
          });
          const resumed = yield* runtime2.start();
          expect(resumed.sessionId).toBe(started.sessionId);
          yield* runtime2.setOrchestratorSelection({
            instanceId,
            model: "gemini-pro-orchestrator-neon",
            options: [{ id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION_ID, value: "gemini-4-neon" }],
          });
          yield* runtime2.prompt({ prompt: [{ type: "text", text: "Follow up" }] });

          const lines = (yield* fs.readFileString(argsLog))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[]; stdin: string });
          expect(lines).toHaveLength(2);
          expect(lines[0]!.args).toContain("--model");
          expect(lines[0]!.args).toContain("Orchestrator (Neon)");
          expect(lines[0]!.args).toContain("--mode");
          expect(lines[0]!.args).toContain("accept-edits");
          expect(lines[0]!.args).toContain(
            JSON.stringify({
              orchestrator: {
                planner: "Gemini Neon (XHigh)",
                executor: "Gemini Helium (Low)",
              },
            }),
          );
          expect(JSON.parse(lines[0]!.stdin)).toEqual({
            event: "user",
            message: { role: "user", content: "Do work" },
          });
          expect(lines[1]!.args).toContain("--resume");
          expect(lines[1]!.args).toContain("conv-123");
          expect(lines[1]!.args).toContain(
            JSON.stringify({
              orchestrator: {
                executor: "Gemini Neon (High)",
              },
            }),
          );
        }),
      ).pipe(Effect.provide(layerTest)),
    );

    it.live("fails resume with -32602 for non-print session ids", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-print-resume-" });
          const runtime = yield* makeAntigravityPrintRuntime({
            executablePath: "/nonexistent/mock",
            profileDirectory: dir,
            cwd: dir,
            baseEnv: {},
            modelSelection,
            resumeSessionId: "acp-session-999",
            getCatalog: Effect.succeed({
              catalogModels,
              availableModels,
              thinkingLevels: new Map(),
            }),
          });
          const err = yield* runtime.start().pipe(Effect.flip);
          expect(err._tag).toBe("AcpRequestError");
          if (err._tag === "AcpRequestError") {
            expect(err.code).toBe(-32602);
          }
        }),
      ).pipe(Effect.provide(layerTest)),
    );

    it.live("cancels a running prompt cleanly", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hostEnv = yield* HostProcess.Environment;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-print-cancel-" });
          const profileDir = path.join(dir, "profile");
          yield* fs.makeDirectory(profileDir, { recursive: true });
          const scriptPath = yield* writeMockAgyScript(
            dir,
            `
console.log(JSON.stringify({ event: "init", conversation_id: "conv-cancel" }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command" } }));
setTimeout(() => {}, 30000);
`,
          );
          const runtime = yield* makeAntigravityPrintRuntime({
            executablePath: scriptPath,
            profileDirectory: profileDir,
            cwd: dir,
            baseEnv: { PATH: hostEnv.PATH },
            modelSelection,
            getCatalog: Effect.succeed({
              catalogModels,
              availableModels,
              thinkingLevels: new Map(),
            }),
          });
          const startedUpdate = yield* Deferred.make<void>();
          yield* runtime.handleSessionUpdate(() =>
            Deferred.succeed(startedUpdate, undefined).pipe(Effect.asVoid),
          );
          yield* runtime.start();
          const dispatched = yield* Deferred.make<void>();
          const fiber = yield* runtime
            .prompt({ prompt: [{ type: "text", text: "Wait forever" }] }, { dispatched })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(dispatched);
          yield* Deferred.await(startedUpdate);
          yield* runtime.cancel;
          const result = yield* Fiber.join(fiber);
          expect(result.stopReason).toBe("cancelled");
        }),
      ).pipe(Effect.provide(layerTest)),
    );

    it.live("surfaces non-zero exit errors", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hostEnv = yield* HostProcess.Environment;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-print-err-" });
          const profileDir = path.join(dir, "profile");
          yield* fs.makeDirectory(profileDir, { recursive: true });
          const scriptPath = yield* writeMockAgyScript(
            dir,
            `
console.error("boom stderr");
process.exit(2);
`,
          );
          const runtime = yield* makeAntigravityPrintRuntime({
            executablePath: scriptPath,
            profileDirectory: profileDir,
            cwd: dir,
            baseEnv: { PATH: hostEnv.PATH },
            modelSelection,
            getCatalog: Effect.succeed({
              catalogModels,
              availableModels,
              thinkingLevels: new Map(),
            }),
          });
          yield* runtime.start();
          const err = yield* runtime
            .prompt({ prompt: [{ type: "text", text: "Fail" }] })
            .pipe(Effect.flip);
          expect(err._tag).toBe("AcpTransportError");
          if (err._tag === "AcpTransportError") {
            expect(err.detail).toContain("boom stderr");
          }
        }),
      ).pipe(Effect.provide(layerTest)),
    );
  });
});
