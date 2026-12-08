import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuExternalLink, LuRefreshCw, LuCircleCheck, LuCircleAlert } from "react-icons/lu";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import "./RouteSwitchGuide.css";

type BlockedNode = { name?: string; origin?: string; reason?: string };

type RouteState = {
  ok?: boolean;
  main?: string;
  active?: string;
  blocked?: BlockedNode[];
  candidates?: { name?: string; origin?: string; ok?: boolean }[];
};

type Waiter = {
  ok?: boolean;
  switched?: {
    ok?: boolean;
    granted?: boolean;
    origin?: string;
    name?: string;
    gateway?: { granted?: boolean; direct?: boolean; nodeId?: number; via?: string } | null;
  };
};

const api = () =>
  window.veyra as unknown as {
    routes?: () => Promise<RouteState>;
    routesWait?: (target: string, timeoutSec: number) => Promise<Waiter>;
  };

/**
 * 节点切换引导。
 *
 * 为什么需要这个：直连节点只对「在主站切换过」的设备开放。我们的 OAuth
 * 令牌是第三方应用令牌，调 /api/v1/gateway/handoff 会被直接拒：
 *   403 OAUTH_SCOPE_DENIED「第三方应用令牌只能访问 AI 接口与本人只读资料」
 * 所以客户端没法替用户切节点。正确做法就是引导用户去主站（网络状态浮层）
 * 切一次，这边不断轮询 /gateway/nodes 和节点 probe，通了就自动接上。
 */
export function RouteSwitchGuide({
  open,
  nodes,
  mainUrl,
  onClose,
  onSwitched,
}: {
  open: boolean;
  nodes: BlockedNode[];
  mainUrl?: string;
  onClose: () => void;
  onSwitched: () => void;
}) {
  const { t } = useTranslation("shell");
  const [waiting, setWaiting] = useState(false);
  const [done, setDone] = useState(false);
  const [hint, setHint] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const timerRef = useRef<number | null>(null);
  const tickRef = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (tickRef.current) {
      window.clearInterval(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) {
      stop();
      setWaiting(false);
      setDone(false);
      setHint("");
      setElapsed(0);
    }
  }, [open, stop]);

  useEffect(() => () => stop(), [stop]);

  const startPolling = useCallback(() => {
    const me = api();
    if (!me.routesWait) {
      setHint(t("routeGuide.noApi", { defaultValue: "当前版本不支持自动检测，请手动点「刷新线路」" }));
      return;
    }
    stop();
    setWaiting(true);
    setDone(false);
    setHint("");
    setElapsed(0);

    // 计时器：让用户看到「正在等待」是活的
    tickRef.current = window.setInterval(() => setElapsed((n) => n + 1), 1000);

    // 每 5 秒问一次后端（后端自己再按 3 秒粒度轮询主站）
    const target = nodes[0]?.origin ?? "";
    const poll = async () => {
      try {
        const r = await me.routesWait?.(target, 20);
        if (r?.ok) {
          stop();
          setWaiting(false);
          setDone(true);
          setHint(
            t("routeGuide.switched", {
              defaultValue: "已接通节点 {{name}}，线路已自动切换",
              name: r.switched?.name ?? r.switched?.origin ?? "",
            }),
          );
          window.setTimeout(onSwitched, 900);
        }
      } catch {
        /* 单次失败不算失败，继续轮询 */
      }
    };
    void poll();
    timerRef.current = window.setInterval(() => void poll(), 5000);
  }, [nodes, onSwitched, stop, t]);

  const openSite = () => {
    /* 主站地址来自本地配置（cloud-config.json），不写死在源码里 */
    const url = mainUrl;
    if (!url) return;
    /* Tauri WebView 里 window.open 会被直接拦掉（点了一点反应都没有），
       必须走 veyra_open_external 交给系统浏览器打开。 */
    const me = window.veyra as unknown as {
      openExternal?: (url: string) => Promise<unknown>;
    };
    if (me?.openExternal) {
      void me.openExternal(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  };

  return (
    <Dialog open={open} onClose={onClose} className="mc-routeguide">
      <h2 className="mc-routeguide__title">
        {t("routeGuide.title", { defaultValue: "需要先在主站切换一次节点" })}
      </h2>

      <p className="mc-routeguide__lead">
        {t("routeGuide.lead", {
          defaultValue:
            "这些节点只对在主站切换过的设备开放。客户端不能代替你切换，请到主站点一次，回来这里会自动接上。",
        })}
      </p>

      <div className="mc-routeguide__nodes">
        {nodes.map((n) => (
          <div className="mc-routeguide__node" key={n.origin ?? n.name}>
            <span className="mc-routeguide__nodename">{n.name ?? n.origin}</span>
            <span className="mc-routeguide__nodereason">
              {n.reason ?? t("routeGuide.needGrant", { defaultValue: "未授权" })}
            </span>
          </div>
        ))}
      </div>

      <ol className="mc-routeguide__steps">
        <li>
          {t("routeGuide.step1", {
            defaultValue: "点下面的按钮打开主站，登录同一个账号",
          })}
        </li>
        <li>
          {t("routeGuide.step2", {
            defaultValue: "在页面里的「网络状态」浮层中，把线路切到上面这些节点之一",
          })}
        </li>
        <li>
          {t("routeGuide.step3", {
            defaultValue: "回到这里点「开始检测」，接通后会自动切过去",
          })}
        </li>
      </ol>

      {waiting ? (
        <p className="mc-routeguide__status" data-kind="wait">
          <LuRefreshCw size={13} className="mc-routeguide__spin" />
          {t("routeGuide.waiting", {
            defaultValue: "正在等待主站切换…已等待 {{s}} 秒",
            s: elapsed,
          })}
        </p>
      ) : null}

      {done ? (
        <p className="mc-routeguide__status" data-kind="ok">
          <LuCircleCheck size={13} />
          {hint}
        </p>
      ) : null}

      {!waiting && !done && hint ? (
        <p className="mc-routeguide__status" data-kind="warn">
          <LuCircleAlert size={13} />
          {hint}
        </p>
      ) : null}

      <div className="mc-gitdlg__actions">
        <Button onClick={onClose}>{t("routeGuide.later", { defaultValue: "稍后再说" })}</Button>
        <Button icon={<LuExternalLink size={13} />} onClick={openSite} disabled={!mainUrl}>
          {t("routeGuide.openSite", { defaultValue: "打开主站" })}
        </Button>
        <Button
          variant="primary"
          icon={<LuRefreshCw size={13} />}
          disabled={waiting || done}
          onClick={startPolling}
        >
          {waiting
            ? t("routeGuide.waitingShort", { defaultValue: "检测中…" })
            : t("routeGuide.check", { defaultValue: "开始检测" })}
        </Button>
      </div>
    </Dialog>
  );
}