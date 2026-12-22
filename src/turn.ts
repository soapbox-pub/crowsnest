// One model turn with nothing but the tools we hand it: no shell, no files.
// The manager, the operators' chat and review triage all run this way, so
// a prompt injection in what they read can at worst call those tools.
import { mkdirSync } from "node:fs";
import { createSdkMcpServer, query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AuthProxy } from "./authproxy.ts";
import { config } from "./config.ts";
import { backOff, isLimitError, recordCost, type CostKind } from "./costs.ts";
import { log } from "./log.ts";

export type McpTools = NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]>;

export const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
export const bad = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export interface TurnResult {
  actions: string[];
  thought: string;
  costUsd: number;
}

export async function toolTurn(opts: {
  proxy: AuthProxy;
  kind: CostKind;
  model: string;
  tag: string;
  system: string;
  prompt: string;
  tools: McpTools;
  maxTurns: number;
  effort?: "low" | "medium" | "high";
}): Promise<TurnResult> {
  mkdirSync(config.agentHome, { recursive: true });
  const token = opts.proxy.issue(opts.kind);
  const server = createSdkMcpServer({ name: "crowsnest", version: "1.0.0", tools: opts.tools });
  const actions: string[] = [];
  let thought = "";
  let costUsd = 0;
  try {
    const q = query({
      prompt: opts.prompt,
      options: {
        model: opts.model,
        systemPrompt: opts.system,
        tools: [],
        mcpServers: { crowsnest: server },
        allowedTools: opts.tools.map((t) => `mcp__crowsnest__${t.name}`),
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        maxTurns: opts.maxTurns,
        ...(opts.effort ? { effort: opts.effort } : {}),
        cwd: config.agentHome,
        env: {
          PATH: process.env.PATH,
          HOME: config.agentHome,
          ANTHROPIC_BASE_URL: opts.proxy.baseUrl,
          ANTHROPIC_AUTH_TOKEN: token,
          CLAUDE_AGENT_SDK_CLIENT_APP: "crowsnest/0.1",
          DISABLE_AUTOUPDATER: "1",
        },
      },
    });
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if (m.type === "assistant") {
        for (const b of m.message.content) {
          if (b.type === "tool_use") {
            actions.push(b.name.replace("mcp__crowsnest__", ""));
            log.info(`${opts.tag}: ${b.name.replace("mcp__crowsnest__", "")} ${JSON.stringify(b.input).slice(0, 240)}`);
          }
          if (b.type === "text" && b.text.trim()) thought = b.text.trim().replace(/\s+/g, " ");
        }
      }
      if (m.type === "result") {
        costUsd = m.total_cost_usd ?? 0;
        if (m.subtype !== "success") log.warn(`${opts.tag}: ended ${m.subtype}`);
        if (m.is_error && isLimitError(JSON.stringify(m))) await backOff(`${opts.tag}: ${JSON.stringify(m).slice(0, 300)}`);
      }
    }
  } catch (err) {
    const msg = (err as Error).message;
    if (isLimitError(msg)) await backOff(`${opts.tag}: ${msg}`);
    log.error(`${opts.tag}: failed: ${msg}`);
  } finally {
    opts.proxy.revoke(token);
    await recordCost({ kind: opts.kind, usd: costUsd, model: opts.model });
  }
  log.info(`${opts.tag}: ${actions.length ? actions.join(", ") : "no action"} ($${costUsd.toFixed(3)})${thought ? ` | ${thought.slice(0, 300)}` : ""}`);
  return { actions, thought, costUsd };
}
