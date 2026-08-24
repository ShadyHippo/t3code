// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";
import { MakiSettings, ProviderInstanceId } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { makeMakiTextGeneration } from "./MakiTextGeneration.ts";
const decodeMakiSettings = Schema.decodeSync(MakiSettings);

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const MakiTextGenerationTestLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-maki-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

function makeAcpMakiWrapper(dir: string, env: Record<string, string>): string {
  const binDir = NodePath.join(dir, "bin");
  const makiPath = NodePath.join(binDir, "maki");
  NodeFS.mkdirSync(binDir, { recursive: true });
  NodeFS.writeFileSync(
    makiPath,
    [
      "#!/bin/sh",
      ...Object.entries(env).map(([key, value]) => `export ${key}=${shellSingleQuote(value)}`),
      'if [ "$1" != "acp" ]; then',
      '  printf "%s\\n" "unexpected args: $*" >&2',
      "  exit 11",
      "fi",
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)}`,
      "",
    ].join("\n"),
    "utf8",
  );
  NodeFS.chmodSync(makiPath, 0o755);
  return makiPath;
}

function withFakeAcpMaki<A, E, R>(
  env: Record<string, string>,
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-maki-text-acp-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }),
    );
    const binaryPath = makeAcpMakiWrapper(tempDir, { T3_ACP_MAKI_PROFILE: "1", ...env });
    const config = decodeMakiSettings({ binaryPath });
    const textGeneration = yield* makeMakiTextGeneration(config);
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

function readJsonRpcRequests(
  filePath: string,
): ReadonlyArray<{ readonly method?: string; readonly params?: Record<string, unknown> }> {
  return NodeFS.readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
}

it.layer(MakiTextGenerationTestLayer)("MakiTextGeneration", (it) => {
  it.effect("runs over ACP and switches models through the model config option", () => {
    const requestLogDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-maki-text-log-"),
    );
    const requestLogPath = NodePath.join(requestLogDir, "requests.ndjson");

    return withFakeAcpMaki(
      {
        T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        T3_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          subject: "Add Maki provider",
          body: "Wire up the ACP runtime and headless text generation path.",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/maki",
            stagedSummary: "M apps/server/src/provider/Drivers/MakiDriver.ts",
            stagedPatch: "diff --git a/.../MakiDriver.ts b/.../MakiDriver.ts",
            modelSelection: createModelSelection(
              ProviderInstanceId.make("maki"),
              "opencode-go/kimi-k3",
            ),
          });

          expect(generated.subject).toBe("Add Maki provider");
          expect(generated.body).toBe("Wire up the ACP runtime and headless text generation path.");

          const requests = readJsonRpcRequests(requestLogPath);
          expect(
            requests.find((request) => request.method === "initialize")?.params?.clientCapabilities,
          ).toMatchObject({
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          });
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "model" &&
                request.params?.value === "opencode-go/kimi-k3",
            ),
          ).toBe(true);
          expect(requests.some((request) => request.method === "authenticate")).toBe(false);
          expect(requests.some((request) => request.method === "session/set_model")).toBe(false);
        }),
    );
  });

  it.effect("extracts the JSON object when Maki wraps it in conversational text", () =>
    withFakeAcpMaki(
      {
        T3_ACP_PROMPT_RESPONSE_TEXT: `Sure! Here it is: ${JSON.stringify({
          subject: "Fix maki streaming",
          body: "Collect agent_message_chunk output.",
        })} — hope that helps.`,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/maki",
            stagedSummary: "M apps/server/src/textGeneration/MakiTextGeneration.ts",
            stagedPatch: "diff",
            modelSelection: createModelSelection(ProviderInstanceId.make("maki"), "m"),
          });
          expect(generated.subject).toBe("Fix maki streaming");
          expect(generated.body).toBe("Collect agent_message_chunk output.");
        }),
    ),
  );
});
