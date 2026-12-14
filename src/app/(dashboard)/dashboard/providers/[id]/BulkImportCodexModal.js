"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, Modal } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { parseCodexImportText } from "@/shared/utils/codexImport";
import { useSessionClipboard } from "@/shared/hooks/useSessionClipboard";

const PLACEHOLDER = `{
  "accessToken": "Codex OAuth Access Token",
  "refreshToken": "Codex OAuth Refresh Token",
  "email": "user@example.com"
}`;

export default function BulkImportCodexModal({ isOpen, onClose, onSuccess }) {
  const [jsonText, setJsonText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [parseError, setParseError] = useState("");
  const [result, setResult] = useState(null);
  const [reading, setReading] = useState(false);
  const [fileNotice, setFileNotice] = useState("");
  const updateText = text => {
    setJsonText(text);
    setFileNotice("");
    setParseError("");
    setResult(null);
  };
  const { inputRef, hint, readingClipboard, readClipboard, clearHint } = useSessionClipboard(updateText);

  const readFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length) return;
    setParseError(""); setResult(null); setFileNotice(""); setReading(true);
    try {
      if (new Blob([jsonText]).size + files.reduce((total, file) => total + file.size, 0) > 10 * 1024 * 1024) {
        throw new Error("导入内容总大小不能超过 10 MB。");
      }
      const existing = parseCodexImportText(jsonText);
      const contents = await Promise.all(files.map(async file => {
        try {
          const accounts = parseCodexImportText(await file.text());
          if (!accounts.length) throw new Error("文件中没有账号内容。");
          return accounts;
        } catch (error) { throw new Error(`${file.name}：${error.message || "文件读取失败。"}`); }
      }));
      setJsonText([...existing, ...contents.flat()].map(item =>
        JSON.stringify(typeof item === "string" ? { accessToken: item } : item, null, 2)
      ).join("\n\n"));
      setFileNotice(`已添加 ${files.length} 个文件的内容，可继续选择文件追加。`);
    } catch (error) { setParseError(error.message || "文件读取失败。"); }
    finally { setReading(false); }
  };

  const handleClose = () => {
    if (submitting || reading) return;
    setJsonText("");
    setParseError("");
    setResult(null);
    setFileNotice("");
    clearHint();
    onClose();
  };

  const handleSubmit = async () => {
    setParseError("");
    setResult(null);

    const trimmed = jsonText.trim();
    if (!trimmed) return;

    let accounts;
    try {
      accounts = parseCodexImportText(trimmed);
    } catch (error) { setParseError(error.message); return; }

    if (!accounts || accounts.length === 0) {
      setParseError(translate("No accounts found in input"));
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/oauth/codex/bulk-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accounts }),
      });
      const data = await res.json();
      if (!res.ok) {
        setParseError(data?.error || `Request failed: ${res.status}`);
        return;
      }
      setResult(data);
      if (data.success > 0 && typeof onSuccess === "function") {
        onSuccess();
      }
    } catch (err) {
      setParseError(err.message || translate("Request failed"));
    } finally {
      setSubmitting(false);
    }
  };

  const itemMessages = result?.results?.filter(item => item.message || item.error) || [];

  return (
    <Modal isOpen={isOpen} title="导入 Codex OAuth 账号" onClose={handleClose}>
      <div className="flex flex-col gap-4">
        <p className="text-xs text-text-muted">
          粘贴一个或多个 Codex OAuth 账号 JSON，或选择多个 JSON / TXT 文件。需要首次授权时，请使用「本机浏览器 OAuth」。
        </p>

        <p className="text-xs text-text-muted">
          ChatGPT 网页{" "}
          <a href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer" className="text-primary underline">
            /api/auth/session
          </a>
          的完整 JSON 仅用于给已通过 OAuth 添加的同邮箱、同工作空间账号补录网页 Session。系统会保留原 OAuth 凭证，保存后可在「查看 Session」中查看或导出。
        </p>

        <label className="flex flex-col gap-2 text-xs text-text-muted">
          选择 JSON / TXT 文件（支持多选，内容会追加到下方）
          <input type="file" multiple accept=".json,.txt,application/json,text/plain" onChange={readFiles} disabled={submitting || reading || readingClipboard}
            className="block w-full text-sm file:mr-3 file:rounded file:border-0 file:bg-sidebar file:px-3 file:py-2 file:text-text-main" />
          {reading && <span role="status">正在读取文件…</span>}
          {fileNotice && <span role="status">{fileNotice}</span>}
        </label>

        <Button size="sm" variant="secondary" className="self-start" onClick={readClipboard} disabled={submitting || reading} loading={readingClipboard}>
          读取剪贴板
        </Button>
        {hint && <p role="status" className="text-xs text-text-muted">{hint}</p>}
        <textarea
          ref={inputRef}
          aria-label="导入账号或网页 Session"
          className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[240px] focus:outline-none focus:ring-1 focus:ring-primary"
          placeholder={PLACEHOLDER}
          value={jsonText}
          onChange={event => { clearHint(); updateText(event.target.value); }}
          disabled={submitting || reading}
        />

        {parseError && (
          <p className="text-xs text-red-500 break-words">{parseError}</p>
        )}

        {result && (
          <div className="flex flex-col gap-2">
            <div
              className={`text-sm font-medium ${
                result.failed > 0 ? "text-amber-600 dark:text-amber-400" : "text-green-600 dark:text-green-400"
              }`}
            >
              ✓ {result.success} 项成功
              {result.failed > 0 ? `, ✗ ${result.failed} ${translate("failed")}` : ""}
            </div>
            {itemMessages.length > 0 && (
              <ul className="rounded border border-accent/20 bg-sidebar/50 p-2 text-xs font-mono max-h-40 overflow-y-auto">
                {itemMessages.map((item) => (
                  <li key={item.index} className={item.ok ? "text-text-muted" : "text-red-400"}>
                    [{item.index + 1}] {item.message || item.error}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="flex gap-2">
          <Button
            onClick={handleSubmit}
            fullWidth
            disabled={submitting || reading || readingClipboard || !jsonText.trim()}
          >
            {submitting ? translate("Importing...") : translate("Import All")}
          </Button>
          <Button onClick={handleClose} variant="ghost" fullWidth disabled={submitting || reading}>
            {translate("Close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

BulkImportCodexModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSuccess: PropTypes.func,
};
