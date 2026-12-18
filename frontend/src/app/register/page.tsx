"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Home } from "lucide-react";
import { getApiUrl, passwordTooLong, setAuth } from "@/lib/auth";
import type { AuthResponse } from "@/types";

export default function RegisterPage() {
  const router = useRouter();
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checks = {
    length: Array.from(password).length >= 8,
    upper: /\p{Uppercase}/u.test(password),
    lower: /\p{Lowercase}/u.test(password),
    digit: /\p{Decimal_Number}/u.test(password),
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanName = fullName.trim();
    const cleanEmail = email.trim().toLowerCase();

    if (cleanName.length < 2) {
      setError("Full name must be at least 2 characters.");
      return;
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError("Please enter a valid email address.");
      return;
    }
    if (!checks.length || !checks.upper || !checks.lower || !checks.digit) {
      setError("Please satisfy all password requirements.");
      return;
    }

    if (passwordTooLong(password)) {
      setError("Password must be at most 72 UTF-8 bytes. Some characters use multiple bytes.");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${getApiUrl()}/api/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          full_name: cleanName,
          email: cleanEmail,
          password,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!data || (res.ok && (!data.access_token || !data.user))) {
        throw new Error("Sign-in service unavailable. Please try again.");
      }
      if (!res.ok) {
        const detail =
          typeof data.detail === "string"
            ? data.detail
            : Array.isArray(data.detail)
              ? data.detail[0]?.msg || "Registration failed."
              : "Registration failed.";
        throw new Error(detail);
      }

      const authData = data as AuthResponse;
      setAuth(authData.access_token, authData.user);
      router.push("/workspace");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to create account.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen grid grid-cols-1 md:grid-cols-11" style={{ background: "var(--paper)" }}>
      {/* Left Panel — Orange Accent */}
      <div
        className="hidden md:flex md:col-span-5 flex-col justify-between gap-10 min-h-[460px] p-6"
        style={{ background: "var(--accent)", color: "var(--paper)" }}
      >
        <div className="flex items-center justify-between gap-4">
          <Link href="/" className="inline-flex items-center gap-2.5 no-underline" style={{ color: "var(--paper)" }}>
            <span
              className="inline-block w-5 h-6"
              style={{
                background: "var(--paper)",
                clipPath: "polygon(0 0, 62% 0, 100% 32%, 100% 100%, 0 100%)",
              }}
              aria-hidden="true"
            />
            <span className="font-semibold text-2xl tracking-[-0.045em]">smartdoc</span>
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-xs uppercase tracking-[0.08em] no-underline px-3 py-1.5 rounded-full border transition-opacity hover:opacity-85"
            style={{
              color: "var(--paper)",
              borderColor: "color-mix(in srgb, var(--paper) 45%, transparent)",
              fontFamily: "var(--mono)",
            }}
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Home
          </Link>
        </div>

        <h3
          className="font-medium tracking-[-0.04em] leading-[0.92]"
          style={{ fontSize: "clamp(32px, 6vw, 56px)" }}
        >
          Your PDFs, answerable.
        </h3>
      </div>

      {/* Right Panel — Form */}
      <form
        onSubmit={handleSubmit}
        className="md:col-span-6 flex flex-col justify-center gap-[18px] px-6 py-8 sm:p-10"
        style={{ background: "var(--paper)" }}
      >
        <div className="flex md:hidden items-center justify-between mb-2">
          <Link href="/" className="inline-flex items-center gap-2 no-underline" style={{ color: "var(--ink)" }}>
            <span
              className="inline-block w-4 h-5"
              style={{
                background: "var(--accent)",
                clipPath: "polygon(0 0, 62% 0, 100% 32%, 100% 100%, 0 100%)",
              }}
              aria-hidden="true"
            />
            <span className="font-semibold text-xl tracking-[-0.045em]">smartdoc</span>
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-xs uppercase tracking-[0.08em] no-underline px-3 py-1.5 rounded-full border"
            style={{
              color: "var(--ink)",
              borderColor: "var(--line)",
              fontFamily: "var(--mono)",
            }}
          >
            <Home className="w-3.5 h-3.5" />
            Home
          </Link>
        </div>
        <h3 className="font-medium text-[30px] leading-[1] tracking-[-0.03em]" style={{ color: "var(--ink)" }}>
          Create account
        </h3>

        {error && (
          <div
            className="text-xs rounded px-3.5 py-2.5 border"
            style={{
              color: "var(--danger)",
              background: "#FEF2F2",
              borderColor: "#FECACA",
            }}
          >
            {error}
          </div>
        )}

        <div className="flex flex-col gap-2">
          <label
            htmlFor="fullName"
            className="uppercase tracking-[0.08em] text-xs font-normal"
            style={{
              color: "var(--ink-80)",
              fontFamily: "ui-monospace, Menlo, Consolas, monospace",
            }}
          >
            Full name
          </label>
          <input
            id="fullName"
            type="text"
            autoComplete="name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="Jignesh Prajapati"
            className="h-[46px] px-[14px] border rounded-lg transition-colors"
            style={{
              borderColor: "var(--line)",
              background: "var(--paper)",
              color: "var(--ink)",
              fontSize: "16px",
            }}
          />
        </div>

        <div className="flex flex-col gap-2">
          <label
            htmlFor="email"
            className="uppercase tracking-[0.08em] text-xs font-normal"
            style={{
              color: "var(--ink-80)",
              fontFamily: "ui-monospace, Menlo, Consolas, monospace",
            }}
          >
            Email
          </label>
          <input
            id="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com"
            className="h-[46px] px-[14px] border rounded-lg transition-colors"
            style={{
              borderColor: "var(--line)",
              background: "var(--paper)",
              color: "var(--ink)",
              fontSize: "16px",
            }}
          />
        </div>

        <div className="flex flex-col gap-2">
          <label
            htmlFor="password"
            className="uppercase tracking-[0.08em] text-xs font-normal"
            style={{
              color: "var(--ink-80)",
              fontFamily: "ui-monospace, Menlo, Consolas, monospace",
            }}
          >
            Password
          </label>
          <input
            id="password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Minimum 8 characters"
            className="h-[46px] px-[14px] border rounded-lg transition-colors"
            style={{
              borderColor: password && (!checks.length || !checks.upper || !checks.lower || !checks.digit) ? "var(--danger)" : "var(--line)",
              background: "var(--paper)",
              color: "var(--ink)",
              fontSize: "16px",
            }}
          />
          {password && (!checks.length || !checks.upper || !checks.lower || !checks.digit) && (
            <p className="text-xs" style={{ color: "var(--danger)" }}>
              Use 8 or more characters with uppercase, lowercase and a number.
            </p>
          )}
          <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2 list-none p-0 m-0 text-xs">
            {[
              { ok: checks.length, label: "8+ characters" },
              { ok: checks.lower, label: "One lowercase" },
              { ok: checks.upper, label: "One uppercase" },
              { ok: checks.digit, label: "One number" },
            ].map((rule) => (
              <li
                key={rule.label}
                className="flex items-center gap-2"
                style={{ color: rule.ok ? "var(--ink)" : "var(--ink-80)" }}
              >
                <span
                  className="inline-block w-[10px] h-[10px] rounded-full border"
                  style={{
                    borderColor: rule.ok ? "var(--olive)" : "var(--line)",
                    background: rule.ok ? "var(--olive)" : "transparent",
                  }}
                />
                {rule.label}
              </li>
            ))}
          </ul>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="pill-lg pill-solid pill-block"
          style={{
            position: "relative",
            isolation: "isolate",
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            gap: "8px",
            padding: "16px 24px",
            border: `1px solid var(--accent-text)`,
            borderRadius: "1000px",
            background: "var(--accent-text)",
            color: "var(--paper)",
            font: "400 18px/1.3 ui-monospace, Menlo, Consolas, monospace",
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            textDecoration: "none",
            cursor: "pointer",
            transition: "color 0.2s",
          }}
        >
          {loading ? "Creating..." : "Create account"}
        </button>

        <p className="text-[15px] text-center" style={{ color: "var(--ink-80)" }}>
          Already have an account?{" "}
          <Link href="/login" className="no-underline" style={{ color: "var(--accent-text)" }}>
            Sign in
          </Link>
        </p>
      </form>
    </div>
  );
}
