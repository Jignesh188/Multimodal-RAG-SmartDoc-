"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye, EyeOff, Loader2, ArrowLeft } from "lucide-react";
import { setAuth } from "@/lib/auth";
import type { AuthResponse } from "@/types";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError("Please enter a valid email address.");
      return;
    }
    if (!password) {
      setError("Please enter your password.");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        const detail =
          typeof data.detail === "string"
            ? data.detail
            : Array.isArray(data.detail)
              ? data.detail[0]?.msg || "Invalid credentials."
              : "Sign in failed.";
        throw new Error(detail);
      }

      const authData = data as AuthResponse;
      setAuth(authData.access_token, authData.user);
      router.push("/workspace");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to sign in.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col justify-center bg-[#FAF9F6] text-[#111111] px-4 py-12">
      <div className="w-full max-w-md mx-auto">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[#52525B] hover:text-[#111111] mb-8 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to SmartDoc
        </Link>

        <div className="bg-[#FFFFFF] border border-[#E4E4E7] rounded-lg p-8">
          <div className="flex items-center gap-2.5 mb-6">
            <div className="w-7 h-7 rounded bg-[#111111] text-[#FFFFFF] flex items-center justify-center font-bold text-xs">
              SD
            </div>
            <span className="text-sm font-semibold tracking-tight">SmartDoc</span>
          </div>

          <h1 className="text-xl font-semibold tracking-tight text-[#111111] mb-1">
            Sign in to your account
          </h1>
          <p className="text-sm text-[#52525B] mb-6">
            Access your multimodal PDF workspaces and chat history.
          </p>

          {error && (
            <div className="mb-4 text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-md px-3.5 py-2.5">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div>
              <label htmlFor="email" className="block text-xs font-medium text-[#18181B] mb-1.5">
                Email address
              </label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
                className="w-full border border-[#E4E4E7] bg-[#FFFFFF] rounded-md px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#111111]"
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-xs font-medium text-[#18181B] mb-1.5">
                Password
              </label>
              <div className="relative">
                <input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  className="w-full border border-[#E4E4E7] bg-[#FFFFFF] rounded-md px-3.5 py-2.5 pr-10 text-sm text-[#111111] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#111111]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[#71717A] hover:text-[#111111] cursor-pointer"
                  aria-label="Toggle password visibility"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="mt-2 w-full bg-[#111111] hover:bg-[#27272A] text-[#FFFFFF] py-2.5 rounded-md text-sm font-medium inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60 cursor-pointer"
            >
              {loading && <Loader2 className="w-4 h-4 animate-spin" />}
              {loading ? "Signing in..." : "Sign In"}
            </button>
          </form>

          <p className="mt-6 pt-5 border-t border-[#E4E4E7] text-center text-xs text-[#52525B]">
            Don&apos;t have an account?{" "}
            <Link href="/register" className="font-semibold text-[#111111] hover:underline">
              Create one
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
