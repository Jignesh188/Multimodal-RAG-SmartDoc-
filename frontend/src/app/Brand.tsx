import Link from "next/link";
import { Files } from "lucide-react";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./studio.css";

export const studio =
  "studio " + GeistSans.className + " " + GeistMono.variable;
export function Brand() {
  return (
    <Link className="brand" href="/">
      <Files size={25} strokeWidth={2} color="#f54e0c" />
      smartdoc
    </Link>
  );
}
