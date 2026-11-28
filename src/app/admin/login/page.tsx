import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { isAdmin } from "@/lib/admin-session";
import { isSafeNext } from "@/lib/oauth/fresh-auth";
import { BrandMark } from "@/components/brand";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const raw = (await searchParams).next;
  // An OAuth authorization asks for a fresh sign-in even when the panel session is valid.
  const next = isSafeNext(raw) ? raw : null;
  if (!next && (await isAdmin())) redirect("/admin");
  return (
    <div className="login">
      <div className="login-brand">
        <Link href="/" className="name">
          <BrandMark size={64} className="login-mark" />
          fic-
          <br />
          invoicing
        </Link>
        <p>Italian e-invoices through Fatture in Cloud, for every app on this instance.</p>
      </div>
      <main className="login-form">
        <LoginForm next={next} />
      </main>
    </div>
  );
}
