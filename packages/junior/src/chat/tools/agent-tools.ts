import type { AgentTool } from "@mariozechner/pi-agent-core";
import { serializeGenAiAttribute } from "@/chat/logging";
import { withSpan, type LogContext } from "@/chat/logging";
import { GEN_AI_PROVIDER_NAME } from "@/chat/pi/client";
import { shouldEmitDevAgentTrace } from "@/chat/runtime/dev-agent-trace";
import type { PluginAuthOrchestration } from "@/chat/services/plugin-auth-orchestration";
import { buildReportedProgressStatus } from "@/chat/runtime/report-progress";
import type { AssistantStatusSpec } from "@/chat/slack/assistant-thread/status";
import type { SkillCapabilityRuntime } from "@/chat/capabilities/runtime";
import type { SandboxExecutor } from "@/chat/sandbox/sandbox";
import type { SkillSandbox } from "@/chat/sandbox/skill-sandbox";
import type { ToolDefinition } from "@/chat/tools/definition";
import {
  createJuniorExecutorRuntime,
  unwrapExecutorToolResult,
} from "@/chat/tools/executor-runtime";

/** Wrap tool definitions into Pi Agent tool objects with logging, validation, and sandbox execution. */
export async function createAgentTools(
  tools: Record<string, ToolDefinition<any>>,
  sandbox: SkillSandbox,
  spanContext: LogContext,
  onStatus?: (status: AssistantStatusSpec) => void | Promise<void>,
  sandboxExecutor?: SandboxExecutor,
  capabilityRuntime?: SkillCapabilityRuntime,
  pluginAuthOrchestration?: PluginAuthOrchestration,
  onToolCall?: (toolName: string, params: Record<string, unknown>) => void,
): Promise<AgentTool[]> {
  const shouldTrace = shouldEmitDevAgentTrace();
  const traceToolContext = {
    ...spanContext,
    conversationId: spanContext.conversationId,
    turnId: spanContext.turnId,
    agentId: spanContext.agentId,
  };
  const runtime = await createJuniorExecutorRuntime({
    tools,
    sandbox,
    sandboxExecutor,
    capabilityRuntime,
    pluginAuthOrchestration,
    shouldTrace,
    traceToolContext,
  });
  const executorTools = await runtime.executor.tools.list({
    sourceId: "junior-runtime",
  });

  return executorTools.map((executorTool) => {
    const toolName = executorTool.name;
    const toolDef = tools[toolName]!;

    return {
      name: toolName,
      label: toolName,
      description: toolDef.description,
      parameters: toolDef.inputSchema,
      execute: async (toolCallId: unknown, params: unknown) => {
        const normalizedToolCallId =
          typeof toolCallId === "string" && toolCallId.length > 0
            ? toolCallId
            : undefined;
        const toolArgumentsAttribute = serializeGenAiAttribute(params);
        if (toolName === "reportProgress") {
          const status = buildReportedProgressStatus(params);
          if (status) {
            await onStatus?.(status);
          }
        }
        return withSpan(
          `execute_tool ${toolName}`,
          "gen_ai.execute_tool",
          spanContext,
          async () => {
            const parsed = params as Record<string, unknown>;
            onToolCall?.(toolName, parsed);
            const result = await runtime.executor.tools.invoke(
              executorTool.id,
              parsed,
              {
                onElicitation: "accept-all",
              },
            );
            return unwrapExecutorToolResult(
              result,
              toolName,
              normalizedToolCallId,
              {
                shouldTrace,
                traceToolContext,
              },
            );
          },
          {
            "gen_ai.provider.name": GEN_AI_PROVIDER_NAME,
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": toolName,
            "gen_ai.tool.description": toolDef.description,
            ...(normalizedToolCallId
              ? { "gen_ai.tool.call.id": normalizedToolCallId }
              : {}),
            ...(toolArgumentsAttribute
              ? { "gen_ai.tool.call.arguments": toolArgumentsAttribute }
              : {}),
          },
        );
      },
    };
  });
}
