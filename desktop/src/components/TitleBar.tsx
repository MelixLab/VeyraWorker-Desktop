import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuCopy, LuMinus, LuSquare, LuX } from "react-icons/lu";
import flowerIcon from "../assets/icon.webp";
import { PluginSlot, PluginSlotSingle } from "../plugins/PluginSlot";
import { AnnouncementBar } from "./AnnouncementBar";
import "./TitleBar.css";

/** forceDark：启动画面固定黑底（保留参数兼容调用方） */
export function TitleBar({ forceDark = false, announcements = false }: { forceDark?: boolean; announcements?: boolean }) {
  const [maximized, setMaximized] = useState(false);
  const { t } = useTranslation("shell");
  void forceDark;

  useEffect(() => {
    let disposed = false;
    let receivedEvent = false;

    const unsubscribe = window.veyra?.onWindowStateChange?.((state) => {
      receivedEvent = true;
      if (!disposed) setMaximized(state.isMaximized);
    });

    void window.veyra
      ?.getWindowState?.()
      .then((state) => {
        // 订阅后读取初态；较晚返回的初态不能覆盖用户刚触发的最大化事件。
        if (!disposed && !receivedEvent) setMaximized(state.isMaximized);
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  const windowControls = (
    <>
      <button
        type="button"
        className="mc-winbtn"
        aria-label={t("window.minimize")}
        title={t("window.minimize")}
        onClick={() => void window.veyra?.minimizeWindow?.()}
      >
        <LuMinus size={16} />
      </button>
      <button
        type="button"
        className="mc-winbtn"
        data-maximized={maximized}
        aria-label={maximized ? t("window.restore") : t("window.maximize")}
        title={maximized ? t("window.restore") : t("window.maximize")}
        onClick={() => void window.veyra?.toggleMaximizeWindow?.()}
      >
        {maximized ? <LuCopy size={14} /> : <LuSquare size={13} />}
      </button>
      <button
        type="button"
        className="mc-winbtn mc-winbtn--close"
        aria-label={t("window.close")}
        title={t("window.close")}
        onClick={() => void window.veyra?.closeWindow?.()}
      >
        <LuX size={16} />
      </button>
    </>
  );

  return (
    <header className="mc-titlebar">
      <div className="mc-titlebar__brand">
        <img className="mc-titlebar__flower" src={flowerIcon} alt="" draggable={false} />
        <span className="mc-titlebar__name">VeyraWorker</span>
      </div>

      {/* 公告：紧跟 Logo 右侧，小字号、一行截断；点击弹窗看全文，× 关闭（设置 → 通用可关） */}
      {announcements ? <AnnouncementBar /> : null}

      <PluginSlot name="titlebar.leading" props={{}} />

      <div className="mc-titlebar__plugins">
        <PluginSlot name="titlebar.actions" props={{}} />
      </div>

      <div className="mc-titlebar__controls">
        <PluginSlotSingle
          name="titlebar.controls"
          props={{ maximized }}
          fallback={windowControls}
        />
      </div>
    </header>
  );
}