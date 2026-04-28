import { describe, expect, it } from "vitest";
import { SkillSandbox } from "@/chat/sandbox/skill-sandbox";
import { createTools } from "@/chat/tools";
import { resolveChannelCapabilities } from "@/chat/tools/channel-capabilities";

const noopSandbox = {} as any;

function ctx(channelId?: string) {
  return {
    channelId,
    channelCapabilities: resolveChannelCapabilities(channelId),
    sandbox: noopSandbox,
  };
}

describe("Slack tool registration", () => {
  async function toolNames(channelId?: string) {
    const runtime = await createTools([], {}, ctx(channelId), {
      skillSandbox: new SkillSandbox([], []),
      spanContext: {},
    });
    return new Set((await runtime.listTools()).map((tool) => tool.name));
  }

  it("does not register channel-scope tools in DM context", async () => {
    const tools = await toolNames("D12345");

    expect(tools.has("slackChannelPostMessage")).toBe(false);
    expect(tools.has("slackChannelListMessages")).toBe(false);
    expect(tools.has("slackMessageAddReaction")).toBe(true);
    expect(tools.has("slackCanvasCreate")).toBe(true);
  });

  it("registers channel-scope tools in shared channel context", async () => {
    const tools = await toolNames("C12345");

    expect(tools.has("slackChannelPostMessage")).toBe(true);
    expect(tools.has("slackChannelListMessages")).toBe(true);
    expect(tools.has("slackMessageAddReaction")).toBe(true);
    expect(tools.has("slackCanvasCreate")).toBe(true);
  });

  it("does not register canvas create when channel context is unavailable", async () => {
    const tools = await toolNames();

    expect(tools.has("slackCanvasCreate")).toBe(false);
    expect(tools.has("slackChannelPostMessage")).toBe(false);
    expect(tools.has("slackChannelListMessages")).toBe(false);
    expect(tools.has("slackMessageAddReaction")).toBe(false);
  });
});
