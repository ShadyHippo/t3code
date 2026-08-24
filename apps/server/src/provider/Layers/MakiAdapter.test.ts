// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ApprovalRequestId,
  MakiSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";

import { ServerConfig } from "../../config.ts";
import { makeMakiAdapter, resolveMakiRequestedModeId } from "./MakiAdapter.ts";
const decodeMakiSettings = Schema.decodeSync(MakiSettings);

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");
const mockAgentCommand = process.execPath;

async function makeMockMakiWrapper(extraEnv?: Record<string, string>) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "maki-acp-mock-"));
  const wrapperPath = NodePath.join(dir, "fake-maki.sh");
  const envExports = Object.entries({ T3_ACP_MAKI_PROFILE: "1", ...(extraEnv ?? {}) })
    .map(([key, value]) => `export ${key}=${JSON.stringify(value)}`)
    .join("\n");
  const script = `#!/bin/sh
${envExports}
exec ${JSON.stringify(mockAgentCommand)} ${JSON.stringify(mockAgentPath)} "$@"
`;
  await NodeFSP.writeFile(wrapperPath, script, "utf8");
  await NodeFSP.chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function readJsonLines(filePath: string) {
  const raw = await NodeFSP.readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const makiAdapterTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-maki-adapter-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const makeTestAdapter = (binaryPath: string, options?: Parameters<typeof makeMakiAdapter>[1]) =>
  makeMakiAdapter(decodeMakiSettings({ binaryPath }), options).pipe(Effect.orDie);

describe("resolveMakiRequestedModeId", () => {
  const modeState = {
    currentModeId: "build",
    availableModes: [
      { id: "build", name: "Build" },
      { id: "plan", name: "Plan" },
    ],
  };

  it("maps the plan interaction mode to maki's plan mode", () => {
    expect(resolveMakiRequestedModeId({ interactionMode: "plan", modeState })).toBe("plan");
  });

  it("maps the default interaction mode to maki's build mode", () => {
    expect(resolveMakiRequestedModeId({ interactionMode: "default", modeState })).toBe("build");
  });

  it("returns undefined without mode state", () => {
    expect(resolveMakiRequestedModeId({ interactionMode: "plan", modeState: undefined })).toBe(
      undefined,
    );
  });
});

it.layer(makiAdapterTestLayer)("MakiAdapterLive", (it) => {
  it.effect("starts a session without authenticate and binds model and build mode", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("maki-mock-thread");
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "maki-adapter-request-log-")),
      );
      const requestLogPath = NodePath.join(tempDir, "requests.log");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockMakiWrapper({ T3_ACP_REQUEST_LOG_PATH: requestLogPath }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("maki"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("maki"),
          model: "opencode-go/kimi-k3",
        },
      });

      assert.equal(session.provider, "maki");
      assert.equal(session.model, "opencode-go/kimi-k3");
      assert.deepStrictEqual(session.resumeCursor, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
      });

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const methods = requests.map((request) => request.method);
      assert.notInclude(methods, "authenticate");
      assert.include(methods, "initialize");
      assert.include(methods, "session/set_config_option");
      assert.include(methods, "session/set_mode");
      assert.notInclude(methods, "session/set_model");

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("maps mock ACP prompt flow to runtime events", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("maki-mock-prompt-flow");
      const wrapperPath = yield* Effect.promise(() => makeMockMakiWrapper());
      const adapter = yield* makeTestAdapter(wrapperPath);

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const turnCompleted = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.completed"
              ? Deferred.succeed(turnCompleted, undefined)
              : Effect.void,
          ),
        ),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("maki"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "hello maki",
        attachments: [],
      });

      yield* Deferred.await(turnCompleted);
      yield* Fiber.interrupt(runtimeEventsFiber);
      const types = runtimeEvents.map((e) => e.type);

      assert.includeMembers(types, [
        "session.started",
        "session.state.changed",
        "thread.started",
        "turn.started",
        "content.delta",
        "turn.completed",
      ] as const);

      const delta = runtimeEvents.find((e) => e.type === "content.delta");
      assert.isDefined(delta);
      if (delta?.type === "content.delta") {
        assert.equal(delta.payload.delta, "hello from mock");
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("switches to plan mode when the turn requests the plan interaction mode", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("maki-mock-plan-mode");
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "maki-adapter-plan-")),
      );
      const requestLogPath = NodePath.join(tempDir, "requests.log");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockMakiWrapper({ T3_ACP_REQUEST_LOG_PATH: requestLogPath }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);

      const turnCompleted = yield* Deferred.make<void>();
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "turn.completed"
          ? Deferred.succeed(turnCompleted, undefined).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("maki"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "plan only",
        attachments: [],
        interactionMode: "plan",
      });
      yield* Deferred.await(turnCompleted);
      yield* Fiber.interrupt(eventsFiber);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const setModePayloads = requests
        .filter((request) => request.method === "session/set_mode")
        .map((request) => request.params);
      assert.isTrue(
        setModePayloads.some(
          (payload) =>
            typeof payload === "object" &&
            payload !== null &&
            (payload as Record<string, unknown>).modeId === "plan",
        ),
      );

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("surfaces permission requests and settles them on respond", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("maki-mock-permissions");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockMakiWrapper({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);
      const requestOpened =
        yield* Deferred.make<Extract<ProviderRuntimeEvent, { type: "request.opened" }>>();
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "request.opened"
          ? Deferred.succeed(requestOpened, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("maki"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({ threadId, input: "check permissions", attachments: [] })
        .pipe(Effect.forkChild);
      const requestOpenedEvent = yield* Deferred.await(requestOpened);

      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(String(requestOpenedEvent.requestId)),
        "accept",
      );
      yield* Fiber.join(sendTurnFiber);

      const readySessions = yield* adapter.listSessions();
      const readySession = readySessions.find((session) => session.threadId === threadId);
      assert.equal(readySession?.status, "ready");

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("auto-approves permissions in full-access mode", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("maki-mock-full-access");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockMakiWrapper({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);

      const sawRequest = yield* Deferred.make<void>();
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "request.opened" ? Deferred.succeed(sawRequest, undefined) : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("maki"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({ threadId, input: "run it", attachments: [] });

      // The turn settles without any respondToRequest call.
      const sessions = yield* adapter.listSessions();
      const session = sessions.find((entry) => entry.threadId === threadId);
      assert.equal(session?.status, "ready");

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("closes the ACP child process when a session stops", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("maki-stop-session-close");
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "maki-adapter-exit-log-")),
      );
      const exitLogPath = NodePath.join(tempDir, "exit.log");

      const wrapperPath = yield* Effect.promise(() =>
        makeMockMakiWrapper({ T3_ACP_EXIT_LOG_PATH: exitLogPath }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("maki"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      yield* adapter.stopSession(threadId);

      const readAttempt = (remainingAttempts: number): Effect.Effect<string> =>
        Effect.gen(function* () {
          if (remainingAttempts <= 0) {
            return yield* Effect.die(new Error("Timed out waiting for exit log"));
          }
          const raw = yield* Effect.tryPromise(() => NodeFSP.readFile(exitLogPath, "utf8")).pipe(
            Effect.orElseSucceed(() => ""),
          );
          if (raw.trim().length > 0) {
            return raw;
          }
          yield* Effect.sleep("25 millis");
          return yield* readAttempt(remainingAttempts - 1);
        });
      const exitLog = yield* readAttempt(40);
      assert.include(exitLog, "SIGTERM");
    }),
  );
});
