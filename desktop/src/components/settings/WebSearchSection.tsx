import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { WebFetchProviderPreference, WebSearchProviderPreference } from "../../api";
import { CustomSelect } from "../ui/CustomSelect";
import { FieldRow, Section } from "../ui/Section";
import { Toggle } from "../ui/Toggle";
import "./WebSearchSection.css";

/**
 * 设置 → 网页搜索与获取（搜索与抓取分别选择提供方）。
 * auto 跟随当前模型能力；cloud 走凌汐云端账号（按积分计费），local 在本机直接请求。
 */
export function WebSearchSection({
  searchProvider,
  onSearchProviderChange,
  fetchProvider,
  onFetchProviderChange,
  sendOriginalQuestion,
  onSendOriginalQuestionChange,
}: {
  searchProvider: WebSearchProviderPreference;
  onSearchProviderChange: (value: WebSearchProviderPreference) => void;
  fetchProvider: WebFetchProviderPreference;
  onFetchProviderChange: (value: WebFetchProviderPreference) => void;
  sendOriginalQuestion: boolean;
  onSendOriginalQuestionChange: (value: boolean) => void;
}) {
  const { t } = useTranslation("settings");

  const searchOptions = useMemo(
    () => [
      { value: "auto", label: t("webSearch.searchOptions.auto") },
      { value: "provider-native", label: t("webSearch.searchOptions.providerNative") },
      { value: "cloud", label: t("webSearch.searchOptions.cloud") },
      { value: "off", label: t("webSearch.searchOptions.off") },
    ],
    [t],
  );
  const fetchOptions = useMemo(
    () => [
      { value: "auto", label: t("webSearch.fetchOptions.auto") },
      { value: "local", label: t("webSearch.fetchOptions.local") },
      { value: "cloud", label: t("webSearch.fetchOptions.cloud") },
    ],
    [t],
  );

  return (
    <div className="mc-settings__inner">
      <Section title={t("webSearch.section")} description={t("webSearch.desc")}>
        <FieldRow label={t("webSearch.search.label")} hint={t("webSearch.search.hint")}>
          <CustomSelect
            value={searchProvider}
            options={searchOptions}
            onChange={(value) => onSearchProviderChange(value as WebSearchProviderPreference)}
            ariaLabel={t("webSearch.search.label")}
          />
        </FieldRow>
        <FieldRow label={t("webSearch.fetch.label")} hint={t("webSearch.fetch.hint")}>
          <CustomSelect
            value={fetchProvider}
            options={fetchOptions}
            onChange={(value) => onFetchProviderChange(value as WebFetchProviderPreference)}
            ariaLabel={t("webSearch.fetch.label")}
          />
        </FieldRow>
        <FieldRow
          label={t("webSearch.originalQuestion.label")}
          hint={t("webSearch.originalQuestion.hint")}
        >
          <Toggle
            checked={sendOriginalQuestion}
            onChange={onSendOriginalQuestionChange}
            label={t("webSearch.originalQuestion.label")}
          />
        </FieldRow>
      </Section>
    </div>
  );
}
