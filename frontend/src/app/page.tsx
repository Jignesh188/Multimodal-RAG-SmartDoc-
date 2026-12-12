"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, FileText, Layers, ShieldCheck, Table as TableIcon, Image as ImageIcon } from "lucide-react";
import { getToken } from "@/lib/auth";

export default function LandingPage() {
  const [isLoggedIn, setIsLoggedIn] = useState(false);

  useEffect(() => {
    setIsLoggedIn(Boolean(getToken()));
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-[#FAF9F6] text-[#111111]">
      {/* Minimalist Header */}
      <header className="border-b border-[#E4E4E7] bg-[#FFFFFF]">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded bg-[#111111] text-[#FFFFFF] flex items-center justify-center font-bold text-xs tracking-wider">
              SD
            </div>
            <span className="text-base font-semibold tracking-tight text-[#111111]">
              SmartDoc
            </span>
          </Link>

          <nav className="flex items-center gap-3 text-sm">
            {isLoggedIn ? (
              <Link
                href="/workspace"
                className="bg-[#111111] hover:bg-[#27272A] text-[#FFFFFF] px-4 py-2 rounded-md font-medium inline-flex items-center gap-2 transition-colors"
              >
                Open Workspace
                <ArrowRight className="w-4 h-4" />
              </Link>
            ) : (
              <>
                <Link
                  href="/login"
                  className="text-[#52525B] hover:text-[#111111] px-3 py-2 font-medium transition-colors"
                >
                  Sign In
                </Link>
                <Link
                  href="/register"
                  className="bg-[#111111] hover:bg-[#27272A] text-[#FFFFFF] px-4 py-2 rounded-md font-medium inline-flex items-center gap-2 transition-colors"
                >
                  Get Started
                  <ArrowRight className="w-4 h-4" />
                </Link>
              </>
            )}
          </nav>
        </div>
      </header>

      {/* Hero Section */}
      <main className="flex-1">
        <section className="max-w-6xl mx-auto px-6 pt-20 pb-16 border-b border-[#E4E4E7]">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-[#E4E4E7] bg-[#FFFFFF] text-xs font-medium text-[#52525B] mb-6">
              <span className="w-1.5 h-1.5 rounded-full bg-[#111111]" />
              Multimodal PDF RAG · Groq gpt-oss-20b · NVIDIA nemotron-3.5-embed-8b
            </div>

            <h1 className="text-4xl sm:text-5xl font-semibold tracking-tight text-[#111111] leading-[1.12] mb-6">
              Multimodal document intelligence, built for precision.
            </h1>

            <p className="text-base sm:text-lg text-[#52525B] leading-relaxed mb-8 max-w-2xl">
              SmartDoc parses complex PDFs across 100+ languages—extracting paragraphs,
              structured Markdown tables, and visual charts—indexed in Pinecone and
              MongoDB Atlas with full step-by-step retrieval transparency.
            </p>

            <div className="flex flex-wrap items-center gap-3">
              <Link
                href={isLoggedIn ? "/workspace" : "/register"}
                className="bg-[#111111] hover:bg-[#27272A] text-[#FFFFFF] px-6 py-3 rounded-md text-sm font-medium inline-flex items-center gap-2 transition-colors"
              >
                {isLoggedIn ? "Go to Workspace" : "Create Free Account"}
                <ArrowRight className="w-4 h-4" />
              </Link>
              {!isLoggedIn && (
                <Link
                  href="/login"
                  className="bg-[#FFFFFF] hover:bg-[#F4F4F5] text-[#111111] border border-[#E4E4E7] px-6 py-3 rounded-md text-sm font-medium transition-colors"
                >
                  Sign In to Existing Account
                </Link>
              )}
            </div>
          </div>
        </section>

        {/* Architecture & Capabilities Strip */}
        <section className="max-w-6xl mx-auto px-6 py-16">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-[#FFFFFF] border border-[#E4E4E7] rounded-lg p-6 flex flex-col gap-3">
              <div className="w-9 h-9 rounded border border-[#E4E4E7] bg-[#FAF9F6] flex items-center justify-center text-[#111111]">
                <div className="flex items-center gap-0.5">
                  <FileText className="w-4 h-4" />
                </div>
              </div>
              <h2 className="text-base font-semibold text-[#111111]">
                Text, Tables &amp; Visual Figures
              </h2>
              <p className="text-sm text-[#52525B] leading-relaxed">
                Extracts native text, structured tables, embedded images, and vector-drawn
                diagrams—captioned for semantic retrieval.
              </p>
              <div className="pt-2 flex items-center gap-3 text-xs text-[#71717A]">
                <span className="inline-flex items-center gap-1"><FileText className="w-3.5 h-3.5" /> Text</span>
                <span className="inline-flex items-center gap-1"><TableIcon className="w-3.5 h-3.5" /> Tables</span>
                <span className="inline-flex items-center gap-1"><ImageIcon className="w-3.5 h-3.5" /> Figures</span>
              </div>
            </div>

            <div className="bg-[#FFFFFF] border border-[#E4E4E7] rounded-lg p-6 flex flex-col gap-3">
              <div className="w-9 h-9 rounded border border-[#E4E4E7] bg-[#FAF9F6] flex items-center justify-center text-[#111111]">
                <Layers className="w-4 h-4" />
              </div>
              <h2 className="text-base font-semibold text-[#111111]">
                Transparent Top-K Retrieval
              </h2>
              <p className="text-sm text-[#52525B] leading-relaxed">
                Inspect every retrieved chunk, similarity score, page number, and extracted
                image evidence right alongside the generated answer.
              </p>
            </div>

            <div className="bg-[#FFFFFF] border border-[#E4E4E7] rounded-lg p-6 flex flex-col gap-3">
              <div className="w-9 h-9 rounded border border-[#E4E4E7] bg-[#FAF9F6] flex items-center justify-center text-[#111111]">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <h2 className="text-base font-semibold text-[#111111]">
                Isolated Workspaces &amp; JWT Auth
              </h2>
              <p className="text-sm text-[#52525B] leading-relaxed">
                Every user gets isolated MongoDB Atlas records and a dedicated Pinecone
                namespace secured with bcrypt and JWT authentication.
              </p>
            </div>
          </div>
        </section>
      </main>

      {/* Minimal Footer */}
      <footer className="border-t border-[#E4E4E7] bg-[#FFFFFF] py-6">
        <div className="max-w-6xl mx-auto px-6 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[#71717A]">
          <span>SmartDoc · Multimodal PDF Intelligence</span>
          <span>FastAPI · LangChain · Groq · NVIDIA NIM · MongoDB Atlas · Pinecone</span>
        </div>
      </footer>
    </div>
  );
}
