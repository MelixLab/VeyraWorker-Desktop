import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuArrowUpRight, LuRotateCw } from "react-icons/lu";
import { checkForUpdates, type AppInfo, type UpdateInfo } from "../../api";
import { FieldRow } from "../ui/Section";
import { Spinner } from "../ui/Spinner";
import "./AboutSection.css";

/** 本项目仓库 */
const REPO_URL = "https://github.com/MelixLab/VeyraWorker-Desktop";
/** 上游项目（本项目的二创来源），GPL-3.0-or-later */
const UPSTREAM_URL = "https://github.com/MuLiuSaMa/MeowCode";
const UPSTREAM_AUTHOR = "MuLiuSaMa"; // i18n-allow：原作者署名，不随界面语言改写
const UPSTREAM_AUTHOR_CN = "木流"; // i18n-allow：同上
/** 上游协议：GPL-3.0-or-later，二创同样受其约束 */
const LICENSE_NAME = "GPL-3.0-or-later";
const LICENSE_URL = "https://www.gnu.org/licenses/gpl-3.0.html";
/** 本项目自己的名字 */
const APP_NAME = "VeyraWorker";
const AUTHOR = "MEMZUAC"; // i18n-allow：作者署名是专有名词

export function AboutSection({
  appInfo,
  updateRelease,
  onUpdateDiscovered,
  onOpenUpdate,
  onToast,
}: {
  appInfo: AppInfo | null;
  /** 已发现的新版本（App 启动时静默查一次，结果放上层） */
  updateRelease: UpdateInfo | null;
  /** 手动检查发现新版本：记录让按钮变样并直接弹更新窗口 */
  onUpdateDiscovered: (release: UpdateInfo) => void;
  /** 打开更新弹窗（下载 + 打开安装包） */
  onOpenUpdate: () => void;
  /** 右上角轻提示（检查结果反馈） */
  onToast: (text: string) => void;
}) {
  const { t } = useTranslation("settings");
  /** 商店版（MSIX）：更新交给 Microsoft Store，页面不出现检查更新按钮 */
  const storeManaged = window.veyra.storeManaged;
  const [checking, setChecking] = useState(false);
  /** 防止连点触发多次请求 */
  const busyRef = useRef(false);

  const runCheck = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setChecking(true);
    try {
      const result = await checkForUpdates();
      if (!result.ok) {
        onToast(t("about.checkFailed", { error: result.error }));
        return;
      }
      if (result.hasUpdate) {
        onUpdateDiscovered(result.latest);
        onOpenUpdate();
        return;
      }
      onToast(t("about.upToDate"));
    } catch (error) {
      onToast(t("about.checkFailed", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setChecking(false);
      busyRef.current = false;
    }
  }, [onUpdateDiscovered, onOpenUpdate, onToast, t]);

  if (!appInfo) {
    return (
      <div className="mc-settings__inner">
        <div className="mc-about__loading">
          <Spinner size={20} />
          <span>{t("about.loading")}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="mc-settings__inner">
      <div className="mc-about">
        {/* 只放标题，不显示图标 */}
        <div className="mc-about__hero">
          <h1 className="mc-about__name">{APP_NAME}</h1>
        </div>

        {/* 架构说明：一句话讲清用什么驱动什么 */}
        <section className="mc-about__arch">
          <p className="mc-about__archtext">{t("about.architecture")}</p>
        </section>

        {/* 版本与归属 */}
        <div className="mc-about__rows">
          <FieldRow label={t("about.version")}>
            <div className="mc-about__version">
              <span className="mc-about__value">v{appInfo.version}</span>
              {storeManaged ? null : updateRelease ? (
                <button type="button" className="mc-about__check" data-found onClick={onOpenUpdate}>
                  <LuArrowUpRight size={12} />
                  {t("about.newVersion")}
                </button>
              ) : (
                <button
                  type="button"
                  className="mc-about__check"
                  disabled={checking}
                  onClick={() => void runCheck()}
                >
                  <LuRotateCw size={12} />
                  {checking ? t("about.checking") : t("about.check")}
                </button>
              )}
            </div>
          </FieldRow>

          <FieldRow label={t("about.author")}>
            <span className="mc-about__value">{AUTHOR}</span>
          </FieldRow>

          <FieldRow label={t("about.license")}>
            <button
              type="button"
              className="mc-about__link"
              title={t("about.openInBrowser")}
              onClick={() => void window.veyra.openExternal(LICENSE_URL)}
            >
              {LICENSE_NAME}
              <LuArrowUpRight size={12} />
            </button>
          </FieldRow>

          <FieldRow label={t("about.basedOn")}>
            <button
              type="button"
              className="mc-about__link"
              title={t("about.openInBrowser")}
              onClick={() => void window.veyra.openExternal(UPSTREAM_URL)}
            >
              {UPSTREAM_AUTHOR_CN} / {UPSTREAM_AUTHOR}
              <LuArrowUpRight size={12} />
            </button>
          </FieldRow>

          {REPO_URL ? (
            <FieldRow label={t("about.repo")}>
              <button
                type="button"
                className="mc-about__link"
                title={t("about.openInBrowser")}
                onClick={() => void window.veyra.openExternal(REPO_URL)}
              >
                {REPO_URL}
                <LuArrowUpRight size={12} />
              </button>
            </FieldRow>
          ) : null}
        </div>

        {/* GPL-3.0 要求向用户说明协议与来源，这里做一段常驻声明 */}
        <div className="mc-about__legal">
          <p>{t("about.legalNotice")}</p>
        </div>
      </div>
    </div>
  );
}