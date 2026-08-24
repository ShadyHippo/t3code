import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  applyMakiAcpModelSelection,
  buildMakiAcpSpawnInput,
  currentMakiModelIdFromSessionSetup,
  resolveMakiAcpBaseModelId,
  setMakiSessionMode,
} from "./MakiAcpSupport.ts";

describe("buildMakiAcpSpawnInput", () => {
  it("spawns `maki acp` with the configured binary", () => {
    expect(buildMakiAcpSpawnInput({ binaryPath: "/opt/maki" }, "/tmp/work")).toEqual({
      command: "/opt/maki",
      args: ["acp"],
      cwd: "/tmp/work",
    });
  });

  it("falls back to `maki` on PATH and forwards the environment", () => {
    const env = { MAKI_TEST: "1" };
    const spawn = buildMakiAcpSpawnInput(null, "/tmp/work", env);
    expect(spawn.command).toBe("maki");
    expect(spawn.args).toEqual(["acp"]);
    expect(spawn.env).toBe(env);
  });
});

describe("resolveMakiAcpBaseModelId", () => {
  it("passes global model specs through unchanged", () => {
    expect(resolveMakiAcpBaseModelId("opencode-go/kimi-k3")).toBe("opencode-go/kimi-k3");
    expect(resolveMakiAcpBaseModelId("  ollama-cloud/gpt-oss:20b ")).toBe(
      "ollama-cloud/gpt-oss:20b",
    );
  });

  it("returns undefined for empty selections so maki keeps its own default", () => {
    expect(resolveMakiAcpBaseModelId(null)).toBeUndefined();
    expect(resolveMakiAcpBaseModelId("   ")).toBeUndefined();
    expect(resolveMakiAcpBaseModelId(undefined)).toBeUndefined();
  });
});

describe("currentMakiModelIdFromSessionSetup", () => {
  it("reads the model config option current value", () => {
    expect(
      currentMakiModelIdFromSessionSetup({
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "opencode-go/kimi-k3",
            options: [{ value: "opencode-go/kimi-k3", name: "opencode-go/kimi-k3" }],
          },
        ],
      }),
    ).toBe("opencode-go/kimi-k3");
  });

  it("returns undefined without a model config option", () => {
    expect(currentMakiModelIdFromSessionSetup({})).toBeUndefined();
    expect(
      currentMakiModelIdFromSessionSetup({
        configOptions: [
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [{ value: "low", name: "Low" }],
          },
        ],
      }),
    ).toBeUndefined();
  });
});

describe("applyMakiAcpModelSelection", () => {
  const mapError = (cause: EffectAcpErrors.AcpError) => cause;

  it("is a no-op when the requested model already matches", () =>
    Effect.gen(function* () {
      let setModelCalls = 0;
      const modelId = yield* applyMakiAcpModelSelection({
        runtime: {
          setModel: () =>
            Effect.sync(() => {
              setModelCalls += 1;
            }).pipe(Effect.asVoid),
        },
        currentModelId: "opencode-go/kimi-k3",
        requestedModelId: "opencode-go/kimi-k3",
        mapError,
      });
      expect(setModelCalls).toBe(0);
      expect(modelId).toBe("opencode-go/kimi-k3");
    }));

  it("switches models through the model config option", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const modelId = yield* applyMakiAcpModelSelection({
        runtime: {
          setModel: (model) =>
            Effect.sync(() => {
              requested.push(model);
            }).pipe(Effect.asVoid),
        },
        currentModelId: "opencode-go/kimi-k3",
        requestedModelId: "ollama-cloud/gpt-oss:20b",
        mapError,
      });
      expect(requested).toEqual(["ollama-cloud/gpt-oss:20b"]);
      expect(modelId).toBe("ollama-cloud/gpt-oss:20b");
    }));

  it("keeps maki's own default when nothing is requested", () =>
    Effect.gen(function* () {
      const modelId = yield* applyMakiAcpModelSelection({
        runtime: {
          setModel: () => Effect.void,
        },
        currentModelId: undefined,
        requestedModelId: undefined,
        mapError,
      });
      expect(modelId).toBeUndefined();
    }));
});

describe("setMakiSessionMode", () => {
  it("sends session/set_mode through the runtime", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      yield* setMakiSessionMode({
        runtime: {
          setSessionMode: (modeId) =>
            Effect.sync(() => {
              requested.push(modeId);
            }).pipe(Effect.as({})),
        },
        modeId: "plan",
        mapError: (cause) => cause,
      });
      expect(requested).toEqual(["plan"]);
    }));

  it("maps runtime failures through mapError", () =>
    Effect.gen(function* () {
      const failure = EffectAcpErrors.AcpRequestError.methodNotFound("session/set_mode");
      const error = yield* setMakiSessionMode({
        runtime: {
          setSessionMode: () => Effect.fail(failure),
        },
        modeId: "plan",
        mapError: () => "mapped" as const,
      }).pipe(Effect.flip);
      expect(error).toBe("mapped");
    }));
});
