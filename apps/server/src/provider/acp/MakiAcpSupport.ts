/**
 * MakiAcpSupport — glue between T3 and the `maki acp` runtime.
 *
 * Maki speaks core ACP v1 with no auth methods and no extension methods.
 * Model selection goes through the `model` session config option (maki does
 * not implement `session/set_model`), and mode selection goes through the
 * native `session/set_mode` RPC (maki exposes classic `modes`, not a `mode`
 * config option).
 *
 * @module provider/acp/MakiAcpSupport
 */
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as EffectAcpSchema from "effect-acp/schema";
import { type MakiSettings, ProviderDriverKind } from "@t3tools/contracts";

export const MAKI_DRIVER_KIND = ProviderDriverKind.make("maki");

export interface MakiAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "clientCapabilities" | "spawn"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly makiSettings: MakiAcpRuntimeMakiSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
}

type MakiAcpRuntimeMakiSettings = Pick<MakiSettings, "binaryPath">;

export function buildMakiAcpSpawnInput(
  makiSettings: MakiAcpRuntimeMakiSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: makiSettings?.binaryPath || "maki",
    args: ["acp"],
    cwd,
    ...(environment ? { env: environment } : {}),
  };
}

export const makeMakiAcpRuntime = (
  input: MakiAcpRuntimeInput,
): Effect.Effect<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  Crypto.Crypto | Scope.Scope
> =>
  Effect.gen(function* () {
    const acpContext = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...input,
        spawn: buildMakiAcpSpawnInput(input.makiSettings, input.cwd, input.environment),
        // Maki advertises no auth methods, so the runtime skips
        // `authenticate` entirely; this id is never sent.
        authMethodId: "maki",
      }).pipe(
        Layer.provide(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
        ),
      ),
    );
    return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
      Effect.provide(acpContext),
    );
  });

/**
 * Maki model ids are global "provider/model-id" specs and pass through
 * unchanged. An empty selection means "maki's own default" (its last-used
 * model), so this returns undefined instead of inventing a slug.
 */
export function resolveMakiAcpBaseModelId(model: string | null | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function currentMakiModelIdFromSessionSetup(
  sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse,
): string | undefined {
  for (const option of sessionSetupResult.configOptions ?? []) {
    if (option.category !== "model") continue;
    const currentValue = option.currentValue;
    if (typeof currentValue === "string" && currentValue.trim().length > 0) {
      return currentValue.trim();
    }
  }
  return undefined;
}

export function applyMakiAcpModelSelection<E>(input: {
  readonly runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "setModel">;
  readonly currentModelId: string | undefined;
  readonly requestedModelId: string | undefined;
  readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
}): Effect.Effect<string | undefined, E> {
  const shouldSwitchModel =
    input.requestedModelId !== undefined && input.requestedModelId !== input.currentModelId;
  if (!shouldSwitchModel) {
    return Effect.succeed(input.currentModelId ?? input.requestedModelId);
  }
  return input.runtime
    .setModel(input.requestedModelId)
    .pipe(Effect.mapError(input.mapError), Effect.as(input.requestedModelId));
}

/**
 * Selects a mode through maki's native `session/set_mode`. Maki emits no
 * `current_mode_update` notification in response, so callers track the
 * applied mode themselves.
 */
export function setMakiSessionMode<E>(input: {
  readonly runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "setSessionMode">;
  readonly modeId: string;
  readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
}): Effect.Effect<void, E> {
  return input.runtime
    .setSessionMode(input.modeId)
    .pipe(Effect.mapError(input.mapError), Effect.asVoid);
}
