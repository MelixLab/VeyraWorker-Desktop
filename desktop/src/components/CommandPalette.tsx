import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuSearch } from "react-icons/lu";
import { Dialog } from "./ui/Dialog";
import "./panel/QuickOpenDialog.css";

export type CommandItem = {
  id: string;
  label: string;
  /** 右侧快捷键 / 补充说明 */
  hint?: string;
  run: () => void;
};

/**
 * 全局命令面板（Ctrl+Shift+P）：把应用内常用操作做成可搜索列表。
 * 与 Ctrl+P 文件快开、Ctrl+K 会话检索互不重叠。
 */
export function CommandPalette({
  open,
  items,
  onClose,
}: {
  open: boolean;
  items: CommandItem[];
  onClose: () => void;
}) {
  const { t } = useTranslation("shell");
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIndex(0);
  }, [open]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) =>
      `${item.label} ${item.hint ?? ""}`.toLowerCase().includes(needle),
    );
  }, [items, query]);

  useEffect(() => {
    setIndex(0);
  }, [query, items]);

  // 选中项滚动到可视区
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.children[index] as HTMLElement | undefined;
    active?.scrollIntoView({ block: "nearest" });
  }, [index, results.length]);

  const run = (item: CommandItem) => {
    onClose();
    item.run();
  };

  return (
    <Dialog open={open} onClose={onClose} labelledBy="mc-palette-title" className="mc-quickopen">
      <span className="mc-dialog__title" id="mc-palette-title">
        {t("palette.title")}
      </span>

      <div className="mc-quickopen__search">
        <LuSearch size={14} />
        <input
          autoFocus
          value={query}
          placeholder={t("palette.placeholder")}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setIndex((current) => Math.min(current + 1, Math.max(results.length - 1, 0)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((current) => Math.max(current - 1, 0));
            } else if (event.key === "Enter") {
              event.preventDefault();
              const target = results[index];
              if (target) run(target);
            }
          }}
        />
      </div>

      {results.length === 0 ? (
        <p className="mc-quickopen__empty">{t("palette.empty")}</p>
      ) : (
        <ul className="mc-quickopen__list" ref={listRef}>
          {results.map((item, itemIndex) => (
            <li key={item.id}>
              <button
                type="button"
                className="mc-quickopen__item"
                data-active={itemIndex === index}
                onMouseEnter={() => setIndex(itemIndex)}
                onClick={() => run(item)}
              >
                <span className="mc-quickopen__name mc-truncate">{item.label}</span>
                {item.hint ? (
                  <span className="mc-quickopen__dir mc-truncate">{item.hint}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
