/**
 * 节点选线桥：主站 + 自定义节点、自动选线、手动固定。
 *
 * 对齐旧项目 host/lingxi-endpoints.mjs 的导出：
 *   lingxiRouteStatus()   当前线路状态
 *   lingxiRefreshRoutes() 重新探测
 *   pinLingxiNode(origin) 手动固定（null = 自动）
 *   addLingxiNode / removeLingxiNode 自定义节点
 *
 * 用法：
 *   node host/routes.mjs status
 *   node host/routes.mjs refresh
 *   node host/routes.mjs pin <origin|auto>
 *   node host/routes.mjs add <origin> <name>
 *   node host/routes.mjs remove <origin>
 */
import {
  LINGXI_MAIN,
  addLingxiNode,
  lingxiRefreshRoutes,
  lingxiRouteStatus,
  pinLingxiNode,
  removeLingxiNode,
  waitForGatewaySwitch,
} from "./lingxi-endpoints.mjs";

const cmd = process.argv[2] ?? "status";
const arg1 = process.argv[3];
const arg2 = process.argv[4];

async function main() {
  if (cmd === "status") {
    /*
     * 先把上次落盘的候选恢复出来（模块加载时已做），再决定要不要重新探测。
     * 以前这里无条件 force 探测：主站慢的时候（1s+）每开一次面板就卡一次，
     * 而探测一旦失败 candidates 就变空，界面上的节点「点了刷新才有」。
     * 现在 120s 内直接用缓存，过期才重探。
     */
    let status = await lingxiRouteStatus();
    const stale = !status.pickedAt || Date.now() - status.pickedAt > 120_000;
    if (stale || !Array.isArray(status.candidates) || status.candidates.length === 0) {
      try {
        status = await lingxiRefreshRoutes(true);
      } catch {
        /* 探测失败就把已有状态返回给界面，别把列表清空 */
      }
    }
    return { ok: true, main: LINGXI_MAIN, ...status };
  }

  if (cmd === "refresh") {
    await lingxiRefreshRoutes(true);
    const status = await lingxiRouteStatus();
    return { ok: true, main: LINGXI_MAIN, ...status };
  }

  if (cmd === "pin") {
    /*
     * 手动切换必须「先探测再落盘」：
     *  1) 新进程里 state 是空的，pin 校验会直接失败（未知节点）；
     *  2) 落盘后主进程（Rust 侧）读 route.json 才能拿到新的 active，
     *     进而把云端 provider 的 baseUrl 切过去。
     */
    if (!arg1 || arg1 === "auto") {
      await pinLingxiNode(null);
    } else {
      await pinLingxiNode(arg1);
    }

    let status = await lingxiRouteStatus();
    const afterCandidates = Array.isArray(status?.candidates) ? status.candidates : [];
    if (afterCandidates.length === 0) {
      // 兜底：探测没拿到东西时，至少让界面看到「主站 + 已固定的节点」
      try {
        status = await lingxiRefreshRoutes(true);
      } catch {
        /* 还是失败就用当前状态 */
      }
    }
    return { ok: true, main: LINGXI_MAIN, ...status };
  }

  if (cmd === "wait") {
    /*
     * 等用户在主站切好节点。界面弹引导窗后调这个，轮询到生效为止。
     * 用法：node host/routes.mjs wait [节点origin] [超时秒]
     */
    const target = arg1 && arg1 !== "-" ? arg1 : "";
    const timeoutSec = Number(arg2) > 0 ? Number(arg2) : 180;
    const r = await waitForGatewaySwitch({
      timeoutMs: timeoutSec * 1000,
      intervalMs: 3000,
    });
    const status = await lingxiRouteStatus();
    return { ok: r.ok, main: LINGXI_MAIN, switched: r, ...status };
  }

  if (cmd === "add") {
    if (!arg1) return { ok: false, error: "缺少节点地址" };
    const status = await addLingxiNode(arg1, arg2);
    return { ok: true, main: LINGXI_MAIN, ...status };
  }

  if (cmd === "remove") {
    if (!arg1) return { ok: false, error: "缺少节点地址" };
    const status = await removeLingxiNode(arg1);
    return { ok: true, main: LINGXI_MAIN, ...status };
  }

  return { ok: false, error: `unknown command: ${cmd}` };
}

main()
  .then((r) => console.log(JSON.stringify(r)))
  .catch((e) => console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) })));