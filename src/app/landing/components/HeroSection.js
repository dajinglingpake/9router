"use client";

import Link from "next/link";

export default function HeroSection() {
  return (
    <section className="relative pt-32 pb-20 px-6 min-h-[90vh] flex flex-col items-center justify-center overflow-hidden">
      {/* Glow effect */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[1000px] h-[500px] pointer-events-none" style={{ background: "radial-gradient(closest-side, rgba(229,106,74,0.10), transparent)" }}></div>
      
      <div className="relative z-10 max-w-4xl w-full text-center flex flex-col items-center gap-8">
        {/* Version badge */}
        <div className="inline-flex items-center gap-2 rounded-full border border-[#3a3a3a] bg-[#262626]/50 px-3 py-1 text-xs font-medium text-[#e56a4a]">
          <span className="flex h-2 w-2 rounded-full bg-[#e56a4a] animate-pulse"></span>
          v1.0 is now live
        </div>

        {/* Main heading */}
        <h1 className="text-5xl md:text-7xl font-semibold leading-[1.1] tracking-tight">
          One Endpoint for <br/>
          <span className="text-[#e56a4a]">All AI Providers</span>
        </h1>

        {/* Description */}
        <p className="text-lg md:text-xl text-white/60 max-w-2xl mx-auto font-light">
          AI endpoint proxy with web dashboard - A JavaScript port of CLIProxyAPI. Works seamlessly with Claude Code, OpenAI Codex, Cline, RooCode, and other CLI tools.
        </p>

        {/* CTA Buttons */}
        <div className="flex items-center justify-center w-full">
          <Link href="/dashboard" className="h-12 px-8 rounded-lg bg-[#f97815] hover:bg-[#e0650a] text-[#181411] text-base font-bold transition-all shadow-[0_0_15px_rgba(249,120,21,0.4)] flex items-center gap-2">
            <span className="material-symbols-outlined">rocket_launch</span>
            Get Started
          </Link>
        </div>
      </div>
    </section>
  );
}
