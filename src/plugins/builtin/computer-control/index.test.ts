import { describe, expect, it } from "vitest";
import type { PluginAPI, PluginCommand, PluginTool } from "../../types.js";
import { computerControlPlugin } from "./index.js";

type TestApi = PluginAPI & {
  tools: PluginTool[];
  commands: PluginCommand[];
  hooks: string[];
};

/** 简化 PluginAPI 桩：收集工具、命令和订阅的 hook 名 */
function makeApi(): TestApi {
  const tools: PluginTool[] = [];
  const commands: PluginCommand[] = [];
  const hooks: string[] = [];
  return {
    tools,
    commands,
    hooks,
    registerTool: (tool) => tools.push(tool),
    registerCommand: (cmd) => commands.push(cmd),
    on: (event) => {
      hooks.push(String(event));
    },
    registerRpc: () => {},
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    workspace: process.cwd(),
  } as unknown as TestApi;
}

const EXPECTED_TOOLS = [
  "computer_windows",
  "computer_state",
  "computer_act",
  "computer_click_at",
  "computer_keys",
  "computer_type",
  "computer_window_activate",
  "computer_scroll",
  "computer_drag",
  "computer_clipboard",
];

describe.skipIf(process.platform !== "win32")("computer-control 内置插件", () => {
  it("注册 10 个 computer_* 工具与 computer 命令", () => {
    const api = makeApi();
    computerControlPlugin(api);
    expect(api.tools.map((tool) => tool.name)).toEqual(EXPECTED_TOOLS);
    expect(api.commands.map((cmd) => cmd.name)).toContain("computer");
  });

  it("每个工具都有描述与 JSON Schema 参数", () => {
    const api = makeApi();
    computerControlPlugin(api);
    for (const tool of api.tools) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.parameters.type).toBe("object");
      expect(typeof tool.parameters.properties).toBe("object");
    }
  });

  it("订阅回合事件以驱动 ESC 中止与思考抖动", () => {
    const api = makeApi();
    computerControlPlugin(api);
    expect(api.hooks).toEqual(
      expect.arrayContaining([
        "turn_start",
        "turn_end",
        "tool_execution_end",
        "assistant_message_start",
        "assistant_message_end",
      ]),
    );
  });
});
