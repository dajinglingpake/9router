"use client";

import { useState } from "react";
import Button from "./Button";
import CodexBrowserLoginModal from "./CodexBrowserLoginModal";
import Modal from "./Modal";
import OAuthModal from "./OAuthModal";
import { AI_PROVIDERS } from "@/shared/constants/providers";

export default function CodexReloginButton({ connection, onSuccess, onSessionSaved, iconOnly = false, disabled = false }) {
  const [mode, setMode] = useState(null);
  if (connection.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType)) return null;
  const close = () => setMode(null);
  const openLocalOAuth = () => setMode("oauth");

  return <>
    <button type="button" onClick={() => setMode("choose")} disabled={disabled}
      aria-label="重新登录" title="选择 Codex 重新登录方式"
      className={`${iconOnly ? "flex h-8 w-8 items-center justify-center" : "flex w-full flex-col items-center px-2 py-1"} rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary disabled:opacity-50 dark:hover:bg-white/5`}>
      <span className="material-symbols-outlined text-[18px]">login</span>
      {!iconOnly && <span className="text-[10px] leading-tight">重新登录</span>}
    </button>
    {mode === "choose" && <Modal isOpen onClose={close} title="重新登录 OpenAI Codex">
      <div className="space-y-3">
        <p className="break-all text-sm text-text-muted">{connection.email || connection.name}</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={openLocalOAuth}>本机浏览器 OAuth 重登</Button>
          <Button variant="secondary" onClick={() => setMode("container")}>容器浏览器重登</Button>
        </div>
      </div>
    </Modal>}
    {mode === "container" && <CodexBrowserLoginModal connection={connection} onClose={close} onSuccess={onSuccess} onLocalOAuth={openLocalOAuth} />}
    {mode === "oauth" && <OAuthModal isOpen provider="codex" providerInfo={AI_PROVIDERS.codex}
      reloginConnection={connection} onClose={close} onSuccess={onSuccess} onSessionSaved={onSessionSaved} />}
  </>;
}
