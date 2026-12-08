import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { preloadProviderIcons } from "../data/providerIcons";
import "./BootSplash.css";

/**
 * 启动过渡：不再放 Logo 和光效，只有一层淡入淡出的底色。
 * 数据加载完成后由 App 切走。
 */
export function BootSplash() {
  const { t } = useTranslation("shell");
  // 启动期间预热模型弹层的品牌图标：首次打开模型列表时图标不再慢半拍
  useEffect(() => {
    void preloadProviderIcons();
  }, []);
  return <div className="mc-splash" role="status" aria-label={t("bootSplash.aria")} />;
}
