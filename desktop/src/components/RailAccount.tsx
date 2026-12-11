import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuLogIn, LuLogOut, LuCheck } from "react-icons/lu";
import { RouteSwitchGuide } from "./RouteSwitchGuide";
import { AccountAvatar, AccountIdentity } from "./AccountIdentity";

type Account = {
  ok?: boolean;
  loggedIn?: boolean;
  credits?: number;
  nickname?: string;
  avatar?: string;
  level?: number;
  vip?: boolean;
  quota?: { planName?: string; exhausted?: boolean } | null;
};

type SigninState = {
  ok?: boolean;
  signedToday?: boolean;
  /** 签到后的余额 */
  credits?: number;
  /** 本次签到实际发放的积分（后端字段名是 granted） */
  granted?: number;
  nextAt?: number;
  error?: string;
};

type RouteState = {
  ok?: boolean;
  main?: string;
  active?: string;
  pinned?: string | null;
  auto?: boolean;
  candidates?: {
    origin?: string;
    name?: string;
    rtt?: number | null;
    ok?: boolean;
    needGrant?: boolean;
    reason?: string;
  }[];
  blocked?: { name?: string; origin?: string; reason?: string }[];
};

const api = () =>
  window.veyra as unknown as {
    account?: () => Promise<Account>;
    cloudLogin?: () => Promise<{ loggedIn?: boolean; error?: string }>;
    cloudLogout?: () => Promise<unknown>;
    syncCloudProviders?: () => Promise<{ ok?: boolean; count?: number }>;
    signinStatus?: () => Promise<SigninState>;
    signin?: () => Promise<SigninState>;
    routes?: () => Promise<RouteState>;
    routesRefresh?: () => Promise<RouteState>;
    routesPin?: (origin: string) => Promise<RouteState>;
    /** 等待用户在主站切好节点（轮询），成功后线路自动生效 */
    routesWait?: (target: string, timeoutSec: number) => Promise<unknown>;
    getSettings?: () => Promise<unknown>;
  };

/** 左下角账户：头像 + 积分角标，点开是签到 / 退出 */
export function RailAccount() {
  const { t } = useTranslation("shell");
  const [account, setAccount] = useState<Account | null>(null);
  const [signin, setSignin] = useState<SigninState | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [route, setRoute] = useState<RouteState | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const refreshRoutes = useCallback(async () => {
    const me = api();
    if (!me.routes) return;
    try {
      setRoute(await me.routes());
    } catch {
      /* 线路读不到不影响账户面板 */
    }
  }, []);

  const pinRoute = useCallback(
    async (origin: string) => {
      const me = api();
      if (!me.routesPin) return;
      setBusy(true);
      try {
        setRoute(await me.routesPin(origin));
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  /**
   * 点节点：能用的直接切；被节点拒绝的（40301，需要回主站授权）不硬切，
   * 而是弹引导窗让用户去主站切一次 —— 我们自己切不了，令牌没网关权限。
   */
  const chooseNode = useCallback(
    async (node: NonNullable<RouteState["candidates"]>[number]) => {
      const origin = String(node.origin ?? "");
      if (!origin) return;
      if (node.ok === false && node.needGrant) {
        setGuideOpen(true);
        return;
      }
      await pinRoute(origin);
    },
    [pinRoute],
  );

  const refresh = useCallback(async () => {
    const me = api();
    if (!me.account) return;
    try {
      const next = await me.account();
      setAccount(next);
      if (next.loggedIn && me.signinStatus) {
        setSignin(await me.signinStatus());
      }
      return next;
    } catch {
      setAccount({ loggedIn: false });
      return { loggedIn: false };
    }
  }, []);

  /*
   * 启动阶段 sidecar 可能还没握手完：这时 account() 会返回未登录（甚至抛错），
   * 头像区就显示成「登录」状态 —— 看起来像账号凭空消失了，而且原来要等
   * 5 分钟才有下一次重试。
   *
   * 现在：首次读不到就快速重试几次（1s / 2s / 4s / 8s），拿到登录态就停。
   * 这不影响已登录用户 —— 第一次能读到就直接结束。
   */
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;

    const attempt = async (retries: number) => {
      const result = await refresh();
      if (!alive) return;
      if (result?.loggedIn) return;
      if (retries <= 0) return;
      const delay = 1000 * 2 ** (4 - retries);
      timer = window.setTimeout(() => void attempt(retries - 1), delay);
    };

    void attempt(4);

    // 之后每 5 分钟刷新一次积分
    const interval = window.setInterval(() => void refresh(), 300_000);
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, [refresh]);

  // 登录后读一次线路状态
  useEffect(() => {
    if (account?.loggedIn) void refreshRoutes();
  }, [account?.loggedIn, refreshRoutes]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  /** 登录成功后自动同步云端模型，用户不用手动点 */
  const login = async () => {
    const me = api();
    if (!me.cloudLogin) return;
    setBusy(true);
    setMsg(t("account.waitingBrowser", { defaultValue: "请在浏览器中完成授权…" }));
    try {
      const result = await me.cloudLogin();
      if (result?.loggedIn) {
        setMsg(t("account.syncing", { defaultValue: "正在同步云端模型…" }));
        const synced = await me.syncCloudProviders?.();
        setMsg(
          synced?.ok
            ? t("account.syncDone", { defaultValue: "已接入 {{n}} 个云端模型", n: synced.count ?? 0 })
            : "",
        );
        /*
         * 广播「模型已就绪」。
         *
         * 不广播就会出现：这里提示「已接入 12 个云端模型」，但模型选择器里
         * 一个都没有 —— 因为 syncCloudProviders 把 providers 写进了 settings.json
         * 和 sidecar，App 里的 settings 状态却还是登录前那份空壳，必须手动 F5。
         * 用 window 事件比把回调一层层穿到 Rail 更省事，也不影响别处复用本组件。
         */
        if (synced?.ok) {
          window.dispatchEvent(new CustomEvent("veyra:providers-updated"));
        }
        await refresh();
      } else {
        setMsg(result?.error ?? t("account.loginFailed", { defaultValue: "登录失败" }));
      }
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    const me = api();
    if (!me.cloudLogout) return;
    setBusy(true);
    try {
      await me.cloudLogout();
      setMsg("");
      setSignin(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const doSignin = async () => {
    const me = api();
    if (!me.signin) return;
    setBusy(true);
    try {
      const result = await me.signin();
      if (result.ok) {
        /*
         * 后端返回两个数：
         *   credits —— 签到**之后**的余额（930）
         *   granted —— 本次实际发放的积分（100）
         * 原来这里取了 result.credits，于是提示成「签到成功，+930 积分」，
         * 把总余额当成了本次奖励。有 granted 就用 granted，
         * 老版本后端没这个字段时再退回差值兜底。
         */
        const granted = Number(
          result.granted ??
            (result.credits != null && account?.credits != null
              ? Number(result.credits) - Number(account.credits)
              : 0),
        );
        setMsg(
          t("account.signed", {
            defaultValue: "签到成功，+{{n}} 积分",
            n: granted,
          }),
        );
        setSignin({ ok: true, signedToday: true, credits: result.credits, granted });
        await refresh();
      } else {
        setMsg(result.error ?? t("account.signFailed", { defaultValue: "签到失败" }));
      }
    } finally {
      setBusy(false);
    }
  };

  const loggedIn = Boolean(account?.loggedIn);
  const credits = Number(account?.credits ?? 0);
  const signed = Boolean(signin?.signedToday);
  const name = account?.nickname || t("account.user", { defaultValue: "已登录" });
  const plan = account?.quota?.planName;

  return (
    <div className="mc-railacct" ref={wrapRef}>
      <button
        type="button"
        className="mc-railacct__avatar-btn"
        title={loggedIn ? `${name} · ${credits}` : t("account.loginTip", { defaultValue: "登录凌汐账号" })}
        aria-label={t("account.aria", { defaultValue: "账户" })}
        onClick={() => setOpen((v) => !v)}
      >
        <AccountAvatar src={loggedIn ? account?.avatar : undefined} />
        {loggedIn ? <span className="mc-railacct__badge">{credits}</span> : null}
      </button>

      {open ? (
        <div className="mc-railacct__panel" role="dialog">
          {loggedIn ? (
            <>
              <AccountIdentity name={name} src={account?.avatar}>
                    {t("account.credits", { defaultValue: "积分" })} <b>{credits}</b>
                    {plan ? <em> · {plan}</em> : null}
                    {account?.vip ? <em> · VIP</em> : null}
                  </AccountIdentity>

              <div className="mc-railacct__rows">
                <button
                  type="button"
                  className="mc-railacct__row"
                  disabled={busy || signed}
                  onClick={() => void doSignin()}
                >
                  <span className="mc-railacct__rowicon">
                    {signed ? <LuCheck size={14} /> : <span className="mc-railacct__dot" />}
                  </span>
                  <span className="mc-railacct__rowlabel">
                    {signed
                      ? t("account.signedToday", { defaultValue: "今日已签到" })
                      : t("account.signin", { defaultValue: "每日签到" })}
                  </span>
                </button>

                <button
                  type="button"
                  className="mc-railacct__row"
                  disabled={busy}
                  onClick={() => void logout()}
                >
                  <span className="mc-railacct__rowicon">
                    <LuLogOut size={14} />
                  </span>
                  <span className="mc-railacct__rowlabel">
                    {t("account.logout", { defaultValue: "退出登录" })}
                  </span>
                </button>
              </div>

              {/* 线路：自动选线 + 每一个探测到的节点 */}
              <div className="mc-railacct__routes">
                <div className="mc-railacct__routehead">
                  <span>{t("account.route", { defaultValue: "线路" })}</span>
                  <button
                    type="button"
                    className="mc-railacct__routelink"
                    disabled={busy}
                    onClick={() => void refreshRoutes()}
                  >
                    {t("account.refresh", { defaultValue: "刷新" })}
                  </button>
                </div>

                <button
                  type="button"
                  className="mc-railacct__route"
                  data-on={!route?.pinned}
                  disabled={busy}
                  onClick={() => void pinRoute("auto")}
                >
                  <span className="mc-railacct__radio" />
                  {t("account.routeAuto", { defaultValue: "自动选线" })}
                </button>

                {(route?.candidates ?? []).map((node) => {
                  const origin = String(node.origin ?? "");
                  if (!origin) return null;
                  const isActive = route?.active === origin;
                  const isPinned = route?.pinned === origin;
                  const unusable = node.ok === false;
                  return (
                    <button
                      key={origin}
                      type="button"
                      className="mc-railacct__route"
                      data-on={isPinned}
                      data-off={unusable}
                      disabled={busy}
                      title={node.reason || node.name || origin}
                      onClick={() => void chooseNode(node)}
                    >
                      <span className="mc-railacct__radio" />
                      <span className="mc-railacct__routename">
                        {node.name ?? origin}
                        {isActive ? " ✓" : ""}
                        {unusable && node.needGrant ? " ⚠" : ""}
                      </span>
                      <span className="mc-railacct__routems">
                        {unusable ? t("account.routeNeedGrant", { defaultValue: "需授权" }) : `${node.rtt ?? "-"}ms`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <button
              type="button"
              className="mc-railacct__loginbtn"
              disabled={busy}
              onClick={() => void login()}
            >
              <LuLogIn size={14} />
              {t("account.login", { defaultValue: "登录凌汐账号" })}
            </button>
          )}

          {msg ? <p className="mc-railacct__msg">{msg}</p> : null}
        </div>
      ) : null}

      <RouteSwitchGuide
        open={guideOpen}
        nodes={route?.blocked?.length ? route.blocked : []}
        mainUrl={route?.main}
        onClose={() => setGuideOpen(false)}
        onSwitched={() => {
          setGuideOpen(false);
          void refreshRoutes();
        }}
      />
    </div>
  );
}