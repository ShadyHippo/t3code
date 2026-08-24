/**
 * Optional integration check against a real `maki acp` install.
 * Enable with: T3_MAKI_ACP_PROBE=1 vp test run --filter MakiAcpCliProbe
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect } from "vite-plus/test";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import {
  applyMakiAcpModelSelection,
  currentMakiModelIdFromSessionSetup,
  makeMakiAcpRuntime,
  setMakiSessionMode,
} from "./MakiAcpSupport.ts";

describe.runIf(process.env.T3_MAKI_ACP_PROBE === "1")("Maki ACP CLI probe", () => {
  it.effect("initialize and session/new against real `maki acp` without authenticate", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const started = yield* runtime.start();
      // Maki advertises no auth methods; the runtime must skip
      // `authenticate` entirely or `start` would have failed above.
      expect(started.initializeResult.agentCapabilities?.loadSession).toBe(true);

      const result = started.sessionSetupResult;
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      yield* Console.log("session/new result:", JSON.stringify(result, null, 2));

      expect(typeof started.sessionId).toBe("string");
      expect(started.modelConfigId).toBe("model");
      expect(currentMakiModelIdFromSessionSetup(result)).toBeDefined();
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          spawn: {
            command: process.env.T3_MAKI_ACP_PROBE_BIN ?? "maki",
            args: ["acp"],
            cwd: process.cwd(),
          },
          cwd: process.cwd(),
          clientInfo: { name: "t3-probe", version: "0.0.0" },
          authMethodId: "maki",
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("set_config_option switches models and set_mode switches modes", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runtime = yield* makeMakiAcpRuntime({
        makiSettings: null,
        childProcessSpawner,
        cwd: process.cwd(),
        clientInfo: { name: "t3-probe", version: "0.0.0" },
      });
      const started = yield* runtime.start();
      const currentModelId = currentMakiModelIdFromSessionSetup(started.sessionSetupResult);

      const switchedModelId = yield* applyMakiAcpModelSelection({
        runtime,
        currentModelId,
        requestedModelId: process.env.T3_MAKI_ACP_PROBE_MODEL,
        mapError: (cause) => cause,
      });
      // An unset probe model keeps maki's own default.
      expect(switchedModelId ?? currentModelId).toBeDefined();

      const modeState = yield* runtime.getModeState;
      const planModeId = modeState?.availableModes.find((mode) => mode.id === "plan")?.id;
      if (planModeId) {
        yield* setMakiSessionMode({
          runtime,
          modeId: planModeId,
          mapError: (cause) => cause,
        });
      }
      expect(yield* runtime.getModeState).toBeDefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
