import type { Metadata } from "next";
import { AuthorizeApp } from "@/components/oauth/AuthorizeApp";

export const metadata: Metadata = { title: "Connect an app to Nomad", robots: { index: false } };

export default function AuthorizePage() {
  return <AuthorizeApp />;
}
