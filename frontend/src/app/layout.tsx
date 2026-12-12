import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SmartDoc — Multimodal PDF RAG",
  description:
    "Production-ready Multimodal PDF RAG powered by FastAPI, Groq, NVIDIA Nemotron, MongoDB Atlas, and Pinecone.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="min-h-screen antialiased" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
