// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MakiSettings } from "@t3tools/contracts";

import {
  buildInitialMakiProviderSnapshot,
  buildMakiDiscoveredModelsFromCliOutput,
  checkMakiProviderStatus,
} from "./MakiProvider.ts";

const decodeMakiSettings = Schema.decodeSync(MakiSettings);

describe("buildMakiDiscoveredModelsFromCliOutput", () => {
  it("parses one model per line and drops junk", () => {
    const models = buildMakiDiscoveredModelsFromCliOutput(
      [
        "opencode-go/kimi-k3",
        "",
        "ollama-cloud/gpt-oss:20b",
        "opencode-go/kimi-k3",
        "not-a-spec",
      ].join("\n") + "\n",
    );
    expect(models.map((model) => model.slug)).toEqual([
      "opencode-go/kimi-k3",
      "ollama-cloud/gpt-oss:20b",
    ]);
    expect(models.every((model) => !model.isCustom)).toBe(true);
  });

  it("returns empty output for empty CLI output", () => {
    expect(buildMakiDiscoveredModelsFromCliOutput("")).toEqual([]);
  });
});

describe("buildInitialMakiProviderSnapshot", () => {
  it.effect("returns a disabled snapshot when settings.enabled is false", () =>
    Effect.gen(function* () {
      const snapshot = yield* buildInitialMakiProviderSnapshot(
        decodeMakiSettings({ enabled: false }),
      );
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.status).toBe("disabled");
      expect(snapshot.installed).toBe(false);
      expect(snapshot.message).toContain("disabled");
    }),
  );

  it.effect("returns a disabled snapshot by default — Maki is opt-in", () =>
    Effect.gen(function* () {
      const snapshot = yield* buildInitialMakiProviderSnapshot(decodeMakiSettings({}));
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.status).toBe("disabled");
    }),
  );

  it.effect("returns a pending snapshot when enabled", () =>
    Effect.gen(function* () {
      const snapshot = yield* buildInitialMakiProviderSnapshot(
        decodeMakiSettings({ enabled: true }),
      );
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("warning");
      expect(snapshot.version).toBeNull();
      expect(snapshot.message).toContain("Checking Maki");
    }),
  );
});

it.layer(NodeServices.layer)("checkMakiProviderStatus", (it) => {
  it.effect("reports the binary as missing when the binary path does not resolve", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkMakiProviderStatus(
        decodeMakiSettings({
          enabled: true,
          binaryPath: "/definitely/not/installed/maki-binary",
        }),
      );
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.installed).toBe(false);
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toMatch(/not installed|not on PATH|Failed to execute/);
    }),
  );

  it.effect("discovers models from `maki models` output when healthy", () =>
    Effect.gen(function* () {
      const snapshot = yield* Effect.scoped(
        Effect.gen(function* () {
          // The shell wrapper fakes a healthy install: `--version` prints a
          // version and `models` prints one spec per line.
          const script = [
            "#!/bin/sh",
            'if [ "$1" = "models" ]; then',
            '  printf "opencode-go/kimi-k3\\nollama-cloud/gpt-oss:20b\\n"',
            "  exit 0",
            "fi",
            'printf "maki 0.4.11\\n"',
            "exit 0",
            "",
          ].join("\n");
          const binaryPath = yield* Effect.promise(() =>
            writeTempScript("t3code-maki-success-", script),
          );
          return yield* checkMakiProviderStatus(decodeMakiSettings({ enabled: true, binaryPath }));
        }),
      );

      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBe("0.4.11");
      expect(snapshot.models.map((model) => model.slug)).toEqual([
        "opencode-go/kimi-k3",
        "ollama-cloud/gpt-oss:20b",
      ]);
    }),
  );

  it.effect("merges custom models after discovered models", () =>
    Effect.gen(function* () {
      const snapshot = yield* Effect.scoped(
        Effect.gen(function* () {
          const script = [
            "#!/bin/sh",
            'if [ "$1" = "models" ]; then',
            '  printf "opencode-go/kimi-k3\\n"',
            "  exit 0",
            "fi",
            'printf "maki 0.4.11\\n"',
            "exit 0",
            "",
          ].join("\n");
          const binaryPath = yield* Effect.promise(() =>
            writeTempScript("t3code-maki-custom-", script),
          );
          return yield* checkMakiProviderStatus(
            decodeMakiSettings({ enabled: true, binaryPath, customModels: ["my-provider/mine"] }),
          );
        }),
      );

      expect(snapshot.models.map((model) => model.slug)).toEqual([
        "opencode-go/kimi-k3",
        "my-provider/mine",
      ]);
      expect(snapshot.models.at(-1)?.isCustom).toBe(true);
    }),
  );

  it.effect("falls back to custom models when discovery fails", () =>
    Effect.gen(function* () {
      const snapshot = yield* Effect.scoped(
        Effect.gen(function* () {
          const script = [
            "#!/bin/sh",
            'if [ "$1" = "models" ]; then exit 3; fi',
            'printf "maki 0.4.11\\n"',
            "exit 0",
            "",
          ].join("\n");
          const binaryPath = yield* Effect.promise(() =>
            writeTempScript("t3code-maki-discovery-fail-", script),
          );
          return yield* checkMakiProviderStatus(
            decodeMakiSettings({ enabled: true, binaryPath, customModels: ["my-provider/mine"] }),
          );
        }),
      );

      expect(snapshot.status).toBe("error");
      expect(snapshot.models.map((model) => model.slug)).toEqual(["my-provider/mine"]);
      expect(snapshot.message).toContain("model discovery failed");
    }),
  );
});

async function writeTempScript(prefix: string, script: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  const scriptPath = NodePath.join(dir, "maki");
  await NodeFSP.writeFile(scriptPath, script, "utf8");
  await NodeFSP.chmod(scriptPath, 0o755);
  return scriptPath;
}
