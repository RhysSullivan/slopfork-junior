import {
  createExecutor,
  definePlugin,
  ToolId,
  ToolInvocationResult,
  ToolRegistration,
  type Executor,
} from "@executor-js/sdk";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { LogContext } from "@/chat/logging";
import { serializeGenAiAttribute, setSpanAttributes } from "@/chat/logging";
import { AuthorizationPauseError } from "@/chat/services/auth-pause";
import type { PluginAuthOrchestration } from "@/chat/services/plugin-auth-orchestration";
import type { SkillCapabilityRuntime } from "@/chat/capabilities/runtime";
import type { SandboxExecutor } from "@/chat/sandbox/sandbox";
import type { SkillSandbox } from "@/chat/sandbox/skill-sandbox";
import type { ToolDefinition } from "@/chat/tools/definition";
import { buildSandboxInput } from "@/chat/tools/execution/build-sandbox-input";
import { resolveCredentialInjection } from "@/chat/tools/execution/inject-credentials";
import { normalizeToolResult } from "@/chat/tools/execution/normalize-result";
import { handleToolExecutionError } from "@/chat/tools/execution/tool-error-handler";

const JUNIOR_EXECUTOR_PLUGIN = "junior";
const JUNIOR_EXECUTOR_SOURCE = "junior-runtime";

export interface JuniorExecutorRuntime {
  executor: Executor;
  listTools: () => Promise<JuniorExecutorTool[]>;
  invokeTool: (input: {
    toolId: string;
    toolName: string;
    args: Record<string, unknown>;
    toolCallId?: string;
  }) => Promise<AgentToolResult<unknown>>;
}

export interface JuniorExecutorTool {
  id: string;
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface CreateJuniorExecutorRuntimeOptions {
  tools: Record<string, ToolDefinition<any>>;
  sandbox: SkillSandbox;
  sandboxExecutor?: SandboxExecutor;
  capabilityRuntime?: SkillCapabilityRuntime;
  pluginAuthOrchestration?: PluginAuthOrchestration;
  shouldTrace: boolean;
  traceToolContext: LogContext;
}

async function invokeJuniorTool(
  toolName: string,
  toolDef: ToolDefinition<any>,
  args: unknown,
  options: CreateJuniorExecutorRuntimeOptions,
) {
  const parsed = args as Record<string, unknown>;

  if (typeof toolDef.execute !== "function") {
    const resultDetails = { ok: true };
    const toolResultAttribute = serializeGenAiAttribute(resultDetails);
    if (toolResultAttribute) {
      setSpanAttributes({
        "gen_ai.tool.call.result": toolResultAttribute,
      });
    }
    return {
      content: [{ type: "text", text: "ok" }],
      details: resultDetails,
    };
  }

  const bashCommand =
    toolName === "bash" && typeof parsed.command === "string"
      ? parsed.command.trim()
      : "";
  const injection = resolveCredentialInjection(
    toolName,
    bashCommand,
    options.capabilityRuntime,
    options.sandbox,
  );

  const sandboxInput = buildSandboxInput(toolName, parsed);
  const isSandbox = Boolean(options.sandboxExecutor?.canExecute(toolName));
  const result = isSandbox
    ? await options.sandboxExecutor!.execute({
        toolName,
        input:
          toolName === "bash" && (injection.headerTransforms || injection.env)
            ? {
                ...sandboxInput,
                ...(injection.headerTransforms
                  ? { headerTransforms: injection.headerTransforms }
                  : {}),
                ...(injection.env ? { env: injection.env } : {}),
              }
            : sandboxInput,
      })
    : await toolDef.execute(parsed as never, {
        experimental_context: options.sandbox,
      });

  const normalized = normalizeToolResult(result, isSandbox);
  if (bashCommand && options.pluginAuthOrchestration) {
    await options.pluginAuthOrchestration.handleCommandFailure({
      activeSkill: options.sandbox.getActiveSkill(),
      command: bashCommand,
      details: normalized.details,
    });
  }

  const toolResultAttribute = serializeGenAiAttribute(normalized.details);
  if (toolResultAttribute) {
    setSpanAttributes({
      "gen_ai.tool.call.result": toolResultAttribute,
    });
  }
  return normalized;
}

/** Register Junior's runtime tools with Executor for turn-scoped invocation. */
export async function createJuniorExecutorRuntime(
  options: CreateJuniorExecutorRuntimeOptions,
): Promise<JuniorExecutorRuntime> {
  const toolEntries = Object.entries(options.tools);

  const plugin = definePlugin({
    key: JUNIOR_EXECUTOR_PLUGIN,
    init: async (ctx) => {
      await ctx.tools.registerInvoker(JUNIOR_EXECUTOR_PLUGIN, {
        invoke: async (toolId, args) => {
          const toolName = String(toolId).replace(
            `${JUNIOR_EXECUTOR_PLUGIN}.`,
            "",
          );
          const toolDef = options.tools[toolName];
          if (!toolDef) {
            return new ToolInvocationResult({
              data: null,
              error: new Error(`Unknown Junior tool: ${toolName}`),
            });
          }

          try {
            const data = await invokeJuniorTool(
              toolName,
              toolDef,
              args,
              options,
            );
            return new ToolInvocationResult({ data, error: null });
          } catch (error) {
            return new ToolInvocationResult({ data: null, error });
          }
        },
      });

      await ctx.tools.register(
        toolEntries.map(
          ([toolName, toolDef]) =>
            new ToolRegistration({
              id: ToolId.make(`${JUNIOR_EXECUTOR_PLUGIN}.${toolName}`),
              pluginKey: JUNIOR_EXECUTOR_PLUGIN,
              sourceId: JUNIOR_EXECUTOR_SOURCE,
              name: toolName,
              description: toolDef.description,
              inputSchema: toolDef.inputSchema,
            }),
        ),
      );

      return { extension: {} };
    },
  });

  const executor = await createExecutor({
    scope: { name: "junior-turn" },
    plugins: [plugin],
  });

  return {
    executor,
    listTools: async () => {
      const tools = await executor.tools.list({
        sourceId: JUNIOR_EXECUTOR_SOURCE,
      });
      return Promise.all(
        tools.map(async (tool) => {
          const schema = await executor.tools.schema(tool.id);
          return {
            id: tool.id,
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: schema.inputSchema ?? {},
          };
        }),
      );
    },
    invokeTool: async ({ toolId, toolName, args, toolCallId }) => {
      const result = await executor.tools.invoke(toolId, args, {
        onElicitation: "accept-all",
      });
      return unwrapExecutorToolResult(result, toolName, toolCallId, {
        shouldTrace: options.shouldTrace,
        traceToolContext: options.traceToolContext,
      });
    },
  };
}

function unwrapExecutorToolResult(
  result: ToolInvocationResult,
  toolName: string,
  toolCallId: string | undefined,
  options: Pick<
    CreateJuniorExecutorRuntimeOptions,
    "shouldTrace" | "traceToolContext"
  >,
) {
  if (result.error) {
    if (result.error instanceof AuthorizationPauseError) {
      throw result.error;
    }
    handleToolExecutionError(
      result.error,
      toolName,
      toolCallId,
      options.shouldTrace,
      options.traceToolContext,
    );
  }

  return result.data as AgentToolResult<unknown>;
}
