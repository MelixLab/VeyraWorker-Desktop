import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuCopy, LuPencil, LuSave, LuSearch, LuX } from "react-icons/lu";
import { api, ApiError } from "../../api";
import { highlightToLines } from "../../code-highlight";
import { formatNumber } from "../../i18n/format";
import { diffLines } from "../toolviews/diff";
import { FileIcon } from "../ui/FileIcon";
import { MarkdownDocument } from "../ui/MarkdownDocument";
import { OpenWithButton } from "./OpenWithButton";
import "./FilePreview.css";

/** 单次渲染行数上限（1MB 文本可能上万行，只展示前 N 行并提示） */
const MAX_VIEW_LINES = 3_000;

type PreviewKind = "text" | "markdown" | "html" | "image" | "video" | "audio" | "pdf";

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdown", "mkd"]);
const HTML_EXTS = new Set(["html", "htm"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac"]);

function previewKind(filePath: string): PreviewKind {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (HTML_EXTS.has(ext)) return "html";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  return "text";
}

function joinWorkspacePath(workspace: string, relative: string): string {
  const base = workspace.replace(/[\\/]+$/, "");
  const separator = base.includes("\\") ? "\\" : "/";
  return `${base}${separator}${relative.replace(/[\\/]+/g, separator)}`;
}

/** base64 → Blob URL（图片/视频/音频/PDF 预览） */
function base64ToBlobUrl(contentBase64: string, mime: string): string {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

/** HTML 预览里不参与本地解析的引用：协议地址、协议相对地址、纯锚点 */
function isExternalRef(ref: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref.trim());
}

function dirOfPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

/** 把 HTML/CSS 里的相对引用按所在目录归一成工作区相对路径（去掉查询串与锚点） */
function resolveRelative(baseDir: string, ref: string): string {
  let clean = ref.trim().split("#")[0].split("?")[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // 非法百分号编码按原样处理
  }
  const absolute = clean.startsWith("/") ? clean.slice(1) : `${baseDir}/${clean}`;
  const parts: string[] = [];
  for (const segment of absolute.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

async function readWorkspaceText(relativePath: string): Promise<string> {
  const result = await api<{ content: string }>(
    `/workspace/file?path=${encodeURIComponent(relativePath)}`,
  );
  return result.content;
}

async function readWorkspaceBlobUrl(relativePath: string): Promise<string> {
  const raw = await api<{ mime: string; contentBase64: string }>(
    `/workspace/raw?path=${encodeURIComponent(relativePath)}`,
  );
  return base64ToBlobUrl(raw.contentBase64, raw.mime);
}

/** CSS 里的 url(...) 换成 Blob URL（背景图、字体等同理，避免预览页因相对路径取不到资源） */
async function inlineCssResources(
  css: string,
  cssDir: string,
  blobFor: (ref: string, baseDir: string) => Promise<string> | null,
): Promise<string> {
  const pattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
  const refs = [...new Set([...css.matchAll(pattern)].map((match) => match[2].trim()))].filter(
    (ref) => ref && !isExternalRef(ref),
  );
  if (refs.length === 0) return css;
  const replacements = new Map<string, string>();
  await Promise.all(
    refs.map(async (ref) => {
      try {
        const url = await blobFor(ref, cssDir);
        if (url) replacements.set(ref, url);
      } catch {
        // 单个资源缺失时保留原引用
      }
    }),
  );
  if (replacements.size === 0) return css;
  return css.replace(pattern, (whole, _quote, ref) =>
    replacements.get(String(ref).trim())
      ? `url("${replacements.get(String(ref).trim())}")`
      : whole,
  );
}

/**
 * 生成 HTML 预览文档：把同工作区里的 CSS / JS 自动内联、图片等二进制转 Blob URL。
 * 只处理本地相对引用，网络地址与 data: 原样保留；单个资源失败不影响整页预览。
 */
async function buildHtmlPreview(
  htmlPath: string,
  html: string,
  createdUrls: string[],
): Promise<string> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const htmlDir = dirOfPath(htmlPath);
  const blobTasks = new Map<string, Promise<string>>();

  const blobFor = (ref: string, baseDir: string): Promise<string> | null => {
    if (isExternalRef(ref)) return null;
    const relative = resolveRelative(baseDir, ref);
    if (!relative) return null;
    let task = blobTasks.get(relative);
    if (!task) {
      task = readWorkspaceBlobUrl(relative).then((url) => {
        createdUrls.push(url);
        return url;
      });
      blobTasks.set(relative, task);
    }
    return task;
  };

  await Promise.all([
    ...Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]')).map(
      async (link) => {
        const href = link.getAttribute("href") ?? "";
        if (isExternalRef(href)) return;
        try {
          const relative = resolveRelative(htmlDir, href);
          const css = await readWorkspaceText(relative);
          const style = doc.createElement("style");
          style.textContent = await inlineCssResources(css, dirOfPath(relative), blobFor);
          link.replaceWith(style);
        } catch {
          // 样式缺失时保留原 <link>
        }
      },
    ),
    ...Array.from(doc.querySelectorAll<HTMLScriptElement>("script[src]")).map(async (script) => {
      const src = script.getAttribute("src") ?? "";
      if (isExternalRef(src)) return;
      try {
        const relative = resolveRelative(htmlDir, src);
        const code = await readWorkspaceText(relative);
        const inline = doc.createElement("script");
        for (const attribute of Array.from(script.attributes)) {
          if (attribute.name !== "src") inline.setAttribute(attribute.name, attribute.value);
        }
        inline.textContent = code;
        script.replaceWith(inline);
      } catch {
        // 脚本缺失时保留原 <script src>
      }
    }),
    ...Array.from(
      doc.querySelectorAll<Element>("img[src], source[src], video[src], video[poster], audio[src]"),
    ).map(async (node) => {
      for (const attribute of ["src", "poster"]) {
        const value = node.getAttribute(attribute);
        if (!value) continue;
        const task = blobFor(value, htmlDir);
        if (!task) continue;
        try {
          node.setAttribute(attribute, await task);
        } catch {
          // 资源缺失时保留原引用
        }
      }
    }),
    ...Array.from(doc.querySelectorAll<HTMLStyleElement>("style")).map(async (style) => {
      style.textContent = await inlineCssResources(style.textContent ?? "", htmlDir, blobFor);
    }),
  ]);

  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

/**
 * 文件预览：文本（行号 + 等宽）、图片 / 视频 / 音频 / PDF（经 /workspace/raw 转 Blob）。
 * 工作区限定由服务端保证；二进制 20MB、文本 1MB 上限。
 */
export function FilePreview({ path: relativePath, workspace }: { path: string; workspace?: string }) {
  const { t } = useTranslation("panel");
  const kind = previewKind(relativePath);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; content?: string; message?: string }>({
    status: "loading",
  });
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [htmlDoc, setHtmlDoc] = useState<string | null>(null);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [reloadKey, setReloadKey] = useState(0);
  // 应用内编辑：draft 非 null 即进入编辑态；保存前可切到「差异」预览行内 diff
  const editable = kind === "text" || kind === "markdown" || kind === "html";
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const draftRef = useRef<string | null>(null);
  draftRef.current = draft;
  const dirty = draft !== null && draft !== (state.content ?? "");
  /** 打开/保存时磁盘文件的 mtime：用于乐观并发（防止覆盖别人刚改的内容） */
  const [mtimeMs, setMtimeMs] = useState<number | null>(null);
  const [externalChanged, setExternalChanged] = useState(false);
  /** 查找替换栏 */
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const shadeRef = useRef<HTMLDivElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  savingRef.current = saving;

  // 外部改动当前文件：编辑中只打冲突标记（不覆盖草稿），否则自动重新拉取
  useEffect(() => {
    const normalized = relativePath.split("\\").join("/");
    const off = window.veyra.onEvent((event) => {
      const payload = event as { type?: string; paths?: string[] };
      if (payload.type !== "workspace_changed" || !Array.isArray(payload.paths)) return;
      if (!payload.paths.some((item) => item.split("\\").join("/") === normalized)) return;
      if (draftRef.current !== null) {
        setExternalChanged(true);
        return;
      }
      setReloadKey((current) => current + 1);
    });
    return off;
  }, [relativePath]);

  useEffect(() => {
    setView("preview");
    setDraft(null);
    setShowDiff(false);
    setSaveError(null);
    setExternalChanged(false);
    setFindOpen(false);
    setFindText("");
    setReplaceText("");
    setMatchIndex(0);
  }, [relativePath]);

  useEffect(() => {
    let disposed = false;
    let createdUrl: string | null = null;
    setState({ status: "loading" });
    setMediaUrl(null);

    const load = async () => {
      try {
        if (kind === "text" || kind === "markdown" || kind === "html") {
          const result = await api<{ content: string; mtimeMs?: number }>(
            `/workspace/file?path=${encodeURIComponent(relativePath)}`,
          );
          if (!disposed) {
            setState({ status: "ready", content: result.content });
            setMtimeMs(typeof result.mtimeMs === "number" ? result.mtimeMs : null);
          }
          return;
        }
        const raw = await api<{ mime: string; contentBase64: string }>(
          `/workspace/raw?path=${encodeURIComponent(relativePath)}`,
        );
        const url = base64ToBlobUrl(raw.contentBase64, raw.mime);
        createdUrl = url;
        if (disposed) {
          URL.revokeObjectURL(url);
          return;
        }
        setMediaUrl(url);
        setState({ status: "ready" });
      } catch (error) {
        if (!disposed) {
          setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    void load();

    return () => {
      disposed = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [relativePath, kind, reloadKey]);

  // HTML：把页面引用的本地 CSS / JS / 图片一并内联成可直接渲染的 srcdoc
  useEffect(() => {
    if (kind !== "html" || state.status !== "ready") {
      setHtmlDoc(null);
      return;
    }
    let disposed = false;
    const createdUrls: string[] = [];
    setHtmlDoc(null);
    void buildHtmlPreview(relativePath, state.content ?? "", createdUrls)
      .then((document) => {
        if (!disposed) setHtmlDoc(document);
      })
      .catch(() => {
        // 构建失败时留在 loading 文案，不阻塞源码模式
      });
    return () => {
      disposed = true;
      for (const url of createdUrls) URL.revokeObjectURL(url);
    };
  }, [kind, state.status, state.content, relativePath]);

  const lines = useMemo(() => (state.content ?? "").split(/\r?\n/), [state.content]);
  const visible = lines.slice(0, MAX_VIEW_LINES);
  // 语法高亮按行拆分（跨行 span 在行尾闭合、下行重开），颜色走 --code-tok-* 主题令牌
  const highlighted = useMemo(
    () =>
      kind === "text" || kind === "html"
        ? highlightToLines(state.content ?? "", relativePath)
        : null,
    [state.content, relativePath, kind],
  );

  const copyPath = () => {
    void navigator.clipboard?.writeText(relativePath).catch(() => undefined);
  };

  const beginEdit = () => {
    setDraft(state.content ?? "");
    setShowDiff(false);
    setSaveError(null);
    setExternalChanged(false);
    setFindOpen(false);
    setFindText("");
    setReplaceText("");
    setMatchIndex(0);
  };

  const cancelEdit = () => {
    if (dirty && !window.confirm(t("filePreview.discardConfirm"))) return;
    setDraft(null);
    setShowDiff(false);
    setSaveError(null);
    setExternalChanged(false);
    setFindOpen(false);
  };

  const clearAutoSave = () => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  };

  /**
   * 保存草稿。exit=false 用于自动保存：落盘后留在编辑态，以新内容为基线；
   * exit=true 用于手动保存：成功后退出编辑态。
   */
  const persistDraft = async ({ exit, force = false }: { exit: boolean; force?: boolean }) => {
    if (draft === null || savingRef.current) return false;
    setSaving(true);
    savingRef.current = true;
    setSaveError(null);
    try {
      const result = await api<{ mtimeMs?: number }>(
        `/workspace/file?path=${encodeURIComponent(relativePath)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content: draft,
            force,
            ...(mtimeMs !== null ? { ifMtimeMs: mtimeMs } : {}),
          }),
        },
      );
      setState({ status: "ready", content: draft });
      setMtimeMs(typeof result?.mtimeMs === "number" ? result.mtimeMs : null);
      setExternalChanged(false);
      if (exit) {
        setDraft(null);
        setShowDiff(false);
        setFindOpen(false);
      }
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // 文件在编辑期间被外部改动：交给顶部冲突条处理
        setExternalChanged(true);
      }
      setSaveError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  const saveDraft = () => void persistDraft({ exit: true });

  /** 冲突处理：以磁盘内容为准，覆盖本地草稿 */
  const reloadFromDisk = async () => {
    try {
      const result = await api<{ content: string; mtimeMs?: number }>(
        `/workspace/file?path=${encodeURIComponent(relativePath)}`,
      );
      setState({ status: "ready", content: result.content });
      if (draftRef.current !== null) setDraft(result.content);
      setMtimeMs(typeof result.mtimeMs === "number" ? result.mtimeMs : null);
      setExternalChanged(false);
      setSaveError(null);
      setMatchIndex(0);
      clearAutoSave();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };

  // 自动保存：停止输入 1.2s 后落盘（冲突/保存中/差异预览时不写）
  useEffect(() => {
    if (draft === null || !dirty || externalChanged || saving) return;
    clearAutoSave();
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null;
      void persistDraft({ exit: false });
    }, 1200);
    return clearAutoSave;
    // persistDraft 每次渲染重建；draft/dirty 变化已足够驱动自动保存
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, dirty, externalChanged, saving]);

  // 编辑态差异预览：原文 → 草稿，行内展示增删
  const diff = useMemo(
    () => (draft !== null ? diffLines(state.content ?? "", draft) : null),
    [draft, state.content],
  );

  // 编辑态的语法高亮与行号
  const draftLines = useMemo(() => (draft ?? "").split("\n"), [draft]);
  const highlightedDraft = useMemo(
    () => (draft !== null ? `${highlightToLines(draft, relativePath).join("\n")}\n` : ""),
    [draft, relativePath],
  );
  const gutterText = useMemo(
    () => draftLines.map((_, index) => index + 1).join("\n"),
    [draftLines],
  );

  /** 文本域滚动时同步高亮层与行号列（不触发 React 重渲染） */
  const syncEditorScroll = () => {
    const editor = editorRef.current;
    if (!editor) return;
    if (shadeRef.current) {
      shadeRef.current.style.transform = `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
    }
    if (gutterRef.current) {
      gutterRef.current.style.transform = `translateY(${-editor.scrollTop}px)`;
    }
  };

  useLayoutEffect(() => {
    syncEditorScroll();
  }, [draft]);

  // 查找匹配（大小写不敏感；代码文件足够用）
  const matches = useMemo(() => {
    if (!findText || draft === null) return [] as number[];
    const haystack = draft.toLowerCase();
    const needle = findText.toLowerCase();
    const out: number[] = [];
    if (!needle) return out;
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const at = haystack.indexOf(needle, from);
      if (at < 0) break;
      out.push(at);
      from = at + needle.length;
    }
    return out;
  }, [draft, findText]);

  const focusMatch = (index: number) => {
    const editor = editorRef.current;
    const at = matches[index];
    if (!editor || at === undefined) return;
    editor.focus();
    editor.setSelectionRange(at, at + findText.length);
    // 让选中行进入视口（行高按实际字号计算）
    const line = (draft ?? "").slice(0, at).split("\n").length - 1;
    const lineHeight = Number.parseFloat(window.getComputedStyle(editor).lineHeight) || 22;
    editor.scrollTop = Math.max(0, line * lineHeight - editor.clientHeight / 2);
    syncEditorScroll();
    setMatchIndex(index);
  };

  const findNext = (direction: 1 | -1) => {
    if (!matches.length) return;
    const next = (matchIndex + direction + matches.length) % matches.length;
    focusMatch(next);
  };

  const replaceCurrent = () => {
    if (draft === null || !matches.length) return;
    const at = matches[Math.min(matchIndex, matches.length - 1)];
    const nextDraft = draft.slice(0, at) + replaceText + draft.slice(at + findText.length);
    setDraft(nextDraft);
    window.requestAnimationFrame(() => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      const caret = at + replaceText.length;
      editor.setSelectionRange(caret, caret);
    });
  };

  const replaceAll = () => {
    if (draft === null || !findText) return;
    const escaped = findText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    setDraft(draft.replace(new RegExp(escaped, "gi"), replaceText));
    setMatchIndex(0);
  };

  return (
    <div className="mc-preview">
      <div className="mc-preview__head">
        <FileIcon path={relativePath} size={13} />
        <span className="mc-preview__path mc-truncate" title={relativePath}>
          {relativePath}
        </span>
        {draft === null && (kind === "markdown" || kind === "html") ? (
          <div className="mc-preview__viewtoggle" role="group">
            <button
              type="button"
              data-active={view === "preview"}
              onClick={() => setView("preview")}
            >
              {t("filePreview.preview")}
            </button>
            <button
              type="button"
              data-active={view === "source"}
              onClick={() => setView("source")}
            >
              {t("filePreview.source")}
            </button>
          </div>
        ) : null}
        {draft === null ? (
          editable && state.status === "ready" ? (
            <button
              type="button"
              className="mc-preview__btn"
              aria-label={t("filePreview.edit")}
              title={t("filePreview.edit")}
              onClick={beginEdit}
            >
              <LuPencil size={13} />
            </button>
          ) : null
        ) : (
          <>
            <div className="mc-preview__viewtoggle" role="group">
              <button type="button" data-active={!showDiff} onClick={() => setShowDiff(false)}>
                {t("filePreview.edit")}
              </button>
              <button
                type="button"
                data-active={showDiff}
                disabled={!diff || (diff.added === 0 && diff.removed === 0)}
                onClick={() => setShowDiff(true)}
              >
                {t("filePreview.diff")}
              </button>
            </div>
            <button
              type="button"
              className="mc-preview__btn"
              aria-label={t("filePreview.find")}
              title={t("filePreview.find")}
              data-active={findOpen}
              onClick={() => setFindOpen((value) => !value)}
            >
              <LuSearch size={13} />
            </button>
            <button
              type="button"
              className="mc-preview__btn"
              aria-label={t("filePreview.cancel")}
              title={t("filePreview.cancel")}
              onClick={cancelEdit}
            >
              <LuX size={13} />
            </button>
            <button
              type="button"
              className="mc-preview__btn"
              aria-label={t("filePreview.save")}
              title={saving ? t("filePreview.saving") : t("filePreview.save")}
              disabled={!dirty || saving}
              onClick={() => void saveDraft()}
            >
              <LuSave size={13} />
            </button>
          </>
        )}
        <button type="button" className="mc-preview__btn" aria-label={t("filePreview.copyPath")} title={t("filePreview.copyPath")} onClick={copyPath}>
          <LuCopy size={13} />
        </button>
        <OpenWithButton
          target={workspace ? joinWorkspacePath(workspace, relativePath) : null}
          disabled={!workspace}
        />
      </div>

      {draft !== null && findOpen ? (
        <div className="mc-preview__findbar">
          <input
            className="mc-preview__findinput"
            autoFocus
            value={findText}
            placeholder={t("filePreview.find")}
            onChange={(event) => {
              setFindText(event.target.value);
              setMatchIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                findNext(event.shiftKey ? -1 : 1);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setFindOpen(false);
              }
            }}
          />
          <span className="mc-preview__findcount">
            {findText
              ? matches.length
                ? `${Math.min(matchIndex + 1, matches.length)}/${matches.length}`
                : t("filePreview.noMatches")
              : ""}
          </span>
          <button type="button" className="mc-preview__findbtn" title={t("filePreview.prevMatch")} onClick={() => findNext(-1)}>
            ↑
          </button>
          <button type="button" className="mc-preview__findbtn" title={t("filePreview.nextMatch")} onClick={() => findNext(1)}>
            ↓
          </button>
          <input
            className="mc-preview__findinput"
            value={replaceText}
            placeholder={t("filePreview.replace")}
            onChange={(event) => setReplaceText(event.target.value)}
          />
          <button type="button" className="mc-preview__findbtn" onClick={replaceCurrent} disabled={!matches.length}>
            {t("filePreview.replace")}
          </button>
          <button type="button" className="mc-preview__findbtn" onClick={replaceAll} disabled={!findText}>
            {t("filePreview.replaceAll")}
          </button>
          <button
            type="button"
            className="mc-preview__findbtn"
            aria-label={t("filePreview.cancel")}
            onClick={() => setFindOpen(false)}
          >
            <LuX size={12} />
          </button>
        </div>
      ) : null}

      {externalChanged ? (
        <div className="mc-preview__conflict" role="alert">
          <span className="mc-truncate">{t("filePreview.externalChanged")}</span>
          <button type="button" className="mc-preview__findbtn" onClick={() => void reloadFromDisk()}>
            {t("filePreview.reload")}
          </button>
          <button
            type="button"
            className="mc-preview__findbtn"
            onClick={() => void persistDraft({ exit: false, force: true })}
          >
            {t("filePreview.overwrite")}
          </button>
        </div>
      ) : null}

      {saveError ? (
        <p className="mc-preview__error" role="alert">
          {t("filePreview.saveFailed", { message: saveError })}
        </p>
      ) : null}

      {draft !== null ? (
        showDiff && diff ? (
          <div className="mc-preview__body mc-preview__diff">
            {diff.rows.map((row, index) => (
              <div className="mc-preview__line" data-kind={row.kind} key={index}>
                <span className="mc-preview__no">{row.newNo ?? row.oldNo ?? ""}</span>
                <span className="mc-preview__text">
                  {row.kind === "add" ? "+ " : row.kind === "del" ? "- " : "  "}
                  {row.text || " "}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="mc-preview__editorshell">
            <div className="mc-preview__gutter" aria-hidden="true">
              <div className="mc-preview__guttertext" ref={gutterRef}>
                {gutterText}
              </div>
            </div>
            <div className="mc-preview__editorpane">
              <div className="mc-preview__shade" aria-hidden="true">
                <div
                  className="mc-preview__shadetext"
                  ref={shadeRef}
                  dangerouslySetInnerHTML={{ __html: highlightedDraft }}
                />
              </div>
              <textarea
                ref={editorRef}
                className="mc-preview__editor"
                value={draft}
                aria-label={relativePath}
                spellCheck={false}
                onScroll={syncEditorScroll}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                    event.preventDefault();
                    void saveDraft();
                    return;
                  }
                  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
                    event.preventDefault();
                    setFindOpen(true);
                    window.requestAnimationFrame(() => {
                      document.querySelector<HTMLInputElement>(".mc-preview__findinput")?.focus();
                    });
                    return;
                  }
                  if (event.key === "Tab") {
                    // 保留缩进：Tab 插入两个空格，而不是把焦点移走
                    event.preventDefault();
                    const target = event.currentTarget;
                    const start = target.selectionStart;
                    const end = target.selectionEnd;
                    setDraft(`${draft.slice(0, start)}  ${draft.slice(end)}`);
                    window.requestAnimationFrame(() => {
                      target.setSelectionRange(start + 2, start + 2);
                    });
                    return;
                  }
                  if (event.key === "Enter") {
                    // 自动缩进：新行沿用当前行的前导空白
                    const target = event.currentTarget;
                    const start = target.selectionStart;
                    const lineStart = draft.lastIndexOf("\n", start - 1) + 1;
                    const indent = /^[ \t]*/.exec(draft.slice(lineStart, start))?.[0] ?? "";
                    if (indent) {
                      event.preventDefault();
                      const caret = start + 1 + indent.length;
                      setDraft(
                        `${draft.slice(0, start)}\n${indent}${draft.slice(target.selectionEnd)}`,
                      );
                      window.requestAnimationFrame(() => {
                        target.setSelectionRange(caret, caret);
                      });
                    }
                  }
                }}
              />
            </div>
          </div>
        )
      ) : state.status === "loading" ? (
        <p className="mc-preview__empty">{t("filePreview.loading")}</p>
      ) : state.status === "error" ? (
        <p className="mc-preview__empty">{state.message}</p>
      ) : kind === "image" && mediaUrl ? (
        <div className="mc-preview__mediawrap">
          <img className="mc-preview__media" src={mediaUrl} alt={relativePath} />
        </div>
      ) : kind === "video" && mediaUrl ? (
        <div className="mc-preview__mediawrap">
          <video className="mc-preview__media" src={mediaUrl} controls />
        </div>
      ) : kind === "audio" && mediaUrl ? (
        <div className="mc-preview__mediawrap">
          <audio className="mc-preview__audio" src={mediaUrl} controls />
        </div>
      ) : kind === "pdf" && mediaUrl ? (
        <iframe className="mc-preview__frame" src={mediaUrl} title={relativePath} />
      ) : kind === "html" && view === "preview" && htmlDoc ? (
        <iframe
          className="mc-preview__frame"
          data-html="true"
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
          srcDoc={htmlDoc}
          title={relativePath}
        />
      ) : kind === "html" && view === "preview" ? (
        <p className="mc-preview__empty">{t("filePreview.loading")}</p>
      ) : kind === "markdown" && view === "preview" ? (
        <div className="mc-preview__doc">
          <MarkdownDocument
            content={state.content ?? ""}
            docPath={relativePath}
            workspace={workspace}
          />
        </div>
      ) : (
        <div className="mc-preview__body">
          {visible.map((line, index) => (
            <div className="mc-preview__line" key={index}>
              <span className="mc-preview__no">{index + 1}</span>
              {highlighted ? (
                <span
                  className="mc-preview__text"
                  dangerouslySetInnerHTML={{ __html: highlighted[index] || " " }}
                />
              ) : (
                <span className="mc-preview__text">{line || " "}</span>
              )}
            </div>
          ))}
          {lines.length > MAX_VIEW_LINES ? (
            <p className="mc-preview__truncated">
              {t("filePreview.truncated", {
                shown: formatNumber(MAX_VIEW_LINES),
                total: formatNumber(lines.length),
              })}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
