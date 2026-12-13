import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "smartdoc — Multimodal PDF RAG",
  description:
    "SmartDoc reads a PDF the way a person does: paragraphs, tables and figures. Every answer arrives with the exact chunks it used, scored and cited by page.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
