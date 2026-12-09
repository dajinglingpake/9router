"use client";

import { useRef, useState } from "react";

export function useSessionClipboard(onText) {
  const inputRef = useRef(null);
  const [hint, setHint] = useState("");
  const [readingClipboard, setReadingClipboard] = useState(false);

  const receiveText = text => {
    setHint("");
    onText(text);
  };

  const readClipboard = async () => {
    setReadingClipboard(true);
    let text;
    try {
      text = await navigator.clipboard?.readText?.();
    } catch {
      // Clipboard permission can be denied even in a secure context.
    } finally {
      setReadingClipboard(false);
    }
    if (!inputRef.current) return;
    if (text?.trim()) {
      receiveText(text);
      return;
    }
    setHint(text === undefined
      ? "当前页面无法读取剪贴板，请直接按 Ctrl+V（Mac 按 ⌘V）粘贴。"
      : "剪贴板没有文本，请先复制网页 Session，再按 Ctrl+V（Mac 按 ⌘V）粘贴。");
    inputRef.current.focus();
  };

  return { inputRef, hint, readingClipboard, readClipboard, clearHint: () => setHint("") };
}
