import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { TSchema } from "@sinclair/typebox";
import { serializeGenAiAttribute } from "@/chat/logging";
import { withSpan, type LogContext } from "@/chat/logging";
import { GEN_AI_PROVIDER_NAME } from "@/chat/pi/client";
import { buildReportedProgressStatus } from "@/chat/runtime/report-progress";
import type { AssistantStatusSpec } from "@/chat/slack/assistant-thread/status";
import type { JuniorExecutorRuntime } from "@/chat/tools/executor-runtime";

/** Render Executor-registered tools as Pi Agent tools for the current turn. */
export async function createAgentTools(
  toolRuntime: JuniorExecutorRuntime,
  spanContext: LogContext,
  onStatus?: (status: AssistantStatusSpec) => void | Promise<void>,
  onToolCall?: (toolName: string, params: Record<string, unknown>) => void,
): Promise<AgentTool[]> {
  const executorTools = await toolRuntime.listTools();

  return executorTools.map((executorTool) => {
    const toolName = executorTool.name;

    return {
      name: toolName,
      label: toolName,
      description: executorTool.description,
      parameters: executorTool.inputSchema as TSchema,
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
            return toolRuntime.invokeTool({
              toolId: executorTool.id,
              toolName,
              args: parsed,
              toolCallId: normalizedToolCallId,
            });
          },
          {
            "gen_ai.provider.name": GEN_AI_PROVIDER_NAME,
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": toolName,
            "gen_ai.tool.description": executorTool.description,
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
