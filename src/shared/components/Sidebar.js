"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/shared/utils/cn";
import { APP_CONFIG } from "@/shared/constants/config";
import { MEDIA_PROVIDER_KINDS } from "@/shared/constants/providers";
import useSettingsStore from "@/store/settingsStore";

// const VISIBLE_MEDIA_KINDS = ["embedding", "image", "imageToText", "tts", "stt", "webSearch", "webFetch", "video", "music"];
const VISIBLE_MEDIA_KINDS = ["embedding", "image", "video", "tts", "stt", "systemone"];
// Combined entry: webSearch + webFetch share one page at /dashboard/media-providers/web
const COMBINED_WEB_ITEM = { id: "web", label: "Web Fetch & Search", icon: "travel_explore", href: "/dashboard/media-providers/web" };

const navItems = [
  { href: "/dashboard/endpoint", label: "Endpoint & Key", icon: "api" },
  { href: "/dashboard/providers", label: "Providers", icon: "dns" },
  // { href: "/dashboard/basic-chat", label: "Basic Chat", icon: "chat" }, // Hidden
  { href: "/dashboard/combos", label: "Combo & Vision Adapter", icon: "layers" },
  { href: "/dashboard/usage", label: "Usage", icon: "bar_chart" },
  { href: "/dashboard/system", label: "运行状态", icon: "monitoring" },
  { href: "/dashboard/diagnostics", label: "请求诊断", icon: "query_stats" },
  { href: "/dashboard/quota", label: "Quota Tracker", icon: "data_usage" },
  { href: "/dashboard/token-saver", label: "Token Saver", icon: "savings" },
  // { href: "/dashboard/pxpipe", label: "PXPIPE", icon: "image" },
  { href: "/dashboard/cli-tools", label: "CLI Tools", icon: "terminal" },
];

const debugItems = [
  { href: "/dashboard/console-log", label: "Console Log", icon: "terminal" },
  { href: "/dashboard/translator", label: "Translator", icon: "translate" },
];

const systemItems = [
  { href: "/dashboard/proxy-pools", label: "Proxy Pools", icon: "lan" },
  { href: "/dashboard/skills", label: "Skills", icon: "extension" },
];

export default function Sidebar({ onClose }) {
  const pathname = usePathname();
  const [mediaOpen, setMediaOpen] = useState(false);
  const [enableTranslator, setEnableTranslator] = useState(false);

  useEffect(() => {
    useSettingsStore.getState().fetchSettings().then((data) => {
      if (data?.enableTranslator) setEnableTranslator(true);
    }).catch(() => {});
  }, []);

  const isActive = (href) => {
    if (href === "/dashboard/endpoint") {
      return pathname === "/dashboard" || pathname.startsWith("/dashboard/endpoint");
    }
    return pathname.startsWith(href);
  };

  return (
    <>
      <aside aria-label="Sidebar" className="flex w-72 flex-col lg-glass-strong lg-pane rounded-[28px] overflow-hidden transition-colors duration-300 h-full">
        {/* Traffic lights */}
        <div className="flex items-center gap-2 px-5 pt-4 pb-1.5">
          <div className="w-3 h-3 rounded-full bg-[#FF5F56]" />
          <div className="w-3 h-3 rounded-full bg-[#FFBD2E]" />
          <div className="w-3 h-3 rounded-full bg-[#27C93F]" />
        </div>

        {/* Logo */}
        <div className="px-5 py-3 flex flex-col gap-2">
          <Link href="/dashboard" className="flex items-center gap-3">
            <div className="flex items-center justify-center size-9 rounded-[12px] bg-gradient-to-br from-brand-500 to-brand-700 ring-1 ring-black/5 dark:ring-white/10">
              <span className="material-symbols-outlined text-white text-[20px]">hub</span>
            </div>
            <div className="flex flex-col">
              <h1 className="text-lg font-semibold tracking-tight text-text-main">
                {APP_CONFIG.name}
              </h1>
              <span className="text-xs text-text-muted">v{APP_CONFIG.version}</span>
            </div>
          </Link>
        </div>

        {/* Navigation */}
        <nav aria-label="Main navigation" className="flex-1 px-3 py-1 space-y-0.5 overflow-y-auto custom-scrollbar">
          {navItems.map((item) => (
            <Link
              key={item.href}
              href={item.href}

              aria-current={isActive(item.href) ? "page" : undefined}
              onClick={onClose}
              className={cn(
                "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                isActive(item.href)
                  ? "lg-nav-active text-text-main"
                  : "text-text-muted hover:text-text-main"
              )}
            >
              <span
                className={cn(
                  "material-symbols-outlined text-[12px]",
                  isActive(item.href) ? "fill-1" : "group-hover:text-primary transition-colors"
                )}
              >
                {item.icon}
              </span>
              <span className="text-[13px] font-medium">{item.label}</span>
            </Link>
          ))}

          {/* System section */}
          <div className="pt-4 mt-2 space-y-0.5">
            <p className="px-3 text-[11px] font-semibold text-text-muted uppercase tracking-wider mb-1.5">
              System
            </p>

            {/* Media Providers accordion */}
            <button
              type="button"
              aria-expanded={mediaOpen}
              aria-controls="media-providers-subnav"
              onClick={() => setMediaOpen((v) => !v)}
              className={cn(
                "w-full lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                pathname.startsWith("/dashboard/media-providers")
                  ? "lg-nav-active text-text-main"
                  : "text-text-muted hover:text-text-main"
              )}
            >
              <span className="material-symbols-outlined text-[12px]">perm_media</span>
              <span className="text-[13px] font-medium flex-1 text-left">Media Providers</span>
              <span className="material-symbols-outlined text-[10px] transition-transform" style={{ transform: mediaOpen ? "rotate(180deg)" : "rotate(0deg)" }}>
                expand_more
              </span>
            </button>
            {mediaOpen && (
              <div id="media-providers-subnav" className="pl-3">
                {MEDIA_PROVIDER_KINDS.filter((k) => VISIBLE_MEDIA_KINDS.includes(k.id)).map((kind) => (
                  <Link
                    key={kind.id}
                    href={`/dashboard/media-providers/${kind.id}`}
                    onClick={onClose}
                    className={cn(
                      "lg-nav-item flex items-center gap-2 px-3.5 py-1 rounded-full transition-all group",
                      pathname.startsWith(`/dashboard/media-providers/${kind.id}`)
                        ? "lg-nav-active text-text-main"
                        : "text-text-muted hover:text-text-main"
                    )}
                  >
                    <span className="material-symbols-outlined text-[11px]">{kind.icon}</span>
                    <span className="text-[13px]">{kind.label}</span>
                  </Link>
                ))}
                <Link
                  key={COMBINED_WEB_ITEM.id}
                  href={COMBINED_WEB_ITEM.href}
                  onClick={onClose}
                  className={cn(
                    "lg-nav-item flex items-center gap-2 px-3.5 py-1 rounded-full transition-all group",
                    pathname.startsWith(COMBINED_WEB_ITEM.href)
                      ? "lg-nav-active text-text-main"
                      : "text-text-muted hover:text-text-main"
                  )}
                >
                  <span className="material-symbols-outlined text-[11px]">{COMBINED_WEB_ITEM.icon}</span>
                  <span className="text-[13px]">{COMBINED_WEB_ITEM.label}</span>
                </Link>
              </div>
            )}

            {systemItems.map((item) => (
              <Link
                key={item.href}
                href={item.href}

                aria-current={isActive(item.href) ? "page" : undefined}
                onClick={onClose}
                className={cn(
                  "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                  isActive(item.href)
                    ? "lg-nav-active text-text-main"
                    : "text-text-muted hover:text-text-main"
                )}
              >
                <span
                  className={cn(
                    "material-symbols-outlined text-[12px]",
                    isActive(item.href) ? "fill-1" : "group-hover:text-primary transition-colors"
                  )}
                >
                  {item.icon}
                </span>
                <span className="text-[13px] font-medium">{item.label}</span>
              </Link>
            ))}

            {/* Debug items (inside System section, before Settings) */}
            {debugItems.map((item) => {
              const show = item.href !== "/dashboard/translator" || enableTranslator;
              return show ? (
                <Link
                  key={item.href}
                  href={item.href}

                  aria-current={isActive(item.href) ? "page" : undefined}
                  onClick={onClose}
                  className={cn(
                    "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                    isActive(item.href)
                      ? "lg-nav-active text-text-main"
                      : "text-text-muted hover:text-text-main"
                  )}
                >
                  <span
                    className={cn(
                      "material-symbols-outlined text-[12px]",
                      isActive(item.href) ? "fill-1" : "group-hover:text-primary transition-colors"
                    )}
                  >
                    {item.icon}
                  </span>
                  <span className="text-[13px] font-medium">{item.label}</span>
                </Link>
              ) : null;
            })}

            {/* Settings */}
            <Link
              href="/dashboard/profile"
              aria-current={isActive("/dashboard/profile") ? "page" : undefined}
              onClick={onClose}
              className={cn(
                "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                isActive("/dashboard/profile")
                  ? "lg-nav-active text-text-main"
                  : "text-text-muted hover:text-text-main"
              )}
            >
              <span
                className={cn(
                  "material-symbols-outlined text-[12px]",
                  isActive("/dashboard/profile") ? "fill-1" : "group-hover:text-primary transition-colors"
                )}
              >
                settings
              </span>
              <span className="text-[13px] font-medium">Settings</span>
            </Link>
          </div>
        </nav>

      </aside>

    </>
  );
}

Sidebar.propTypes = {
  onClose: PropTypes.func,
};
