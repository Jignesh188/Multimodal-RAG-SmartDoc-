"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Circle, Eye, EyeOff, FileText, Layers } from "lucide-react";
import { Brand, studio } from "../Brand";
import { getApiUrl, passwordTooLong, setAuth } from "@/lib/auth";
import type { AuthResponse } from "@/types";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  React.useEffect(() => {
    if (
      new URLSearchParams(window.location.search).get("logout") ===
      "unconfirmed"
    ) {
      setError(
        "Signed out on this tab. The server could not confirm session revocation.",
      );
      window.history.replaceState(window.history.state, "", "/login");
    }
  }, []);

  const [visible, show] = useState(false);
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

    if (passwordTooLong(password)) {
      setError(
        "Password must be at most 72 UTF-8 bytes. Some characters use multiple bytes.",
      );
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${getApiUrl()}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, password }),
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
    <div className={studio + " account"}>
      <aside>
        <Brand />
        <div>
          <h1>Every answer anchored to the page it came from.</h1>
          <div className="card sample">
            <strong>
              <FileText /> Attention_Is_All_You_Need.pdf
            </strong>
            <small>Page 3</small>
            <blockquote>
              “Scaled Dot-Product Attention computes the dot products of the
              query with all keys, divides each by √d_k…”
            </blockquote>
          </div>
        </div>
        <p>Multimodal document intelligence across text, tables and figures.</p>
      </aside>
      <main>
        <form onSubmit={handleSubmit}>
          <div className="mobile">
            <Brand />
          </div>
          <header>
            <h2>Welcome back</h2>
            <p>Sign in to continue to your SmartDoc workspace.</p>
          </header>
          {error && (
            <div role="alert" className="alert">
              {error}
            </div>
          )}

          <label>
            Email address
            <input
              required
              autoComplete="email"
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <div>
            <label htmlFor="password">Password</label>
            <div className="secret">
              <input
                id="password"
                required
                autoComplete="current-password"
                type={visible ? "text" : "password"}
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                aria-label={visible ? "Hide password" : "Show password"}
                onClick={() => show(!visible)}
              >
                {visible ? <EyeOff /> : <Eye />}
              </button>
            </div>
          </div>

          <button className="primary" disabled={loading}>
            {loading ? "Please wait…" : "Sign in"}
          </button>
          <p className="center">
            New to SmartDoc? <Link href="/register">Create account</Link>
          </p>
        </form>
      </main>
    </div>
  );
}
