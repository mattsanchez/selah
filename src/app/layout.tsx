import type { Metadata } from "next";

import { AccountGuard } from "@/components/account/account-guard";
import { OwnerBar } from "@/components/owner/owner-bar";
import { getOwner } from "@/lib/auth/owner";
import { getSiteTitle } from "@/lib/site";

import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const title = await getSiteTitle();
  return {
    title: { default: title, template: `%s · ${title}` },
    description: "A self-hostable, open source lifestream for daily Bible reading.",
  };
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // Undefined when the session could not be read: the page says nothing about who it is for.
  const account = await getOwner().then(
    (owner) => owner?.id ?? null,
    () => undefined,
  );
  return (
    <html lang="en">
      <body className="min-h-screen bg-stone-50 text-stone-900 antialiased dark:bg-stone-950 dark:text-stone-100">
        <AccountGuard account={account} />
        <OwnerBar />
        {children}
      </body>
    </html>
  );
}
