import type { ToolResult } from "../shared";

/**
 * registerTool 的最小介面：正式環境由 app/api/mcp/route.ts 把 mcp-handler 的 McpServer 轉接進來，
 * 單元測試用一個只會收集 handler 的假 server。
 */
export type ToolConfig = {
  title: string;
  description: string;
  inputSchema: unknown;
  annotations: Record<string, boolean>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolHandler = (args: any) => Promise<ToolResult>;

export type ToolRegistrar = {
  registerTool(name: string, config: ToolConfig, handler: ToolHandler): unknown;
};
