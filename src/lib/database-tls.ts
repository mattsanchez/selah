import { X509Certificate } from "node:crypto";
import { checkServerIdentity, type ConnectionOptions } from "node:tls";

// How the app's login (SELAH_APP_DATABASE_URL) verifies the database it
// reaches with ?sslmode=verify-full: see docs/authorization.md. For a server
// whose certificate authority is its own, as Supabase's is, and which cannot
// be given a file (NODE_EXTRA_CA_CERTS), SELAH_DATABASE_CA holds the PEM.
// No message here quotes the certificate or the URL.

type Env = Record<string, string | undefined>;

const BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;
const NOT_PEM =
  "SELAH_DATABASE_CA must be one or more PEM certificates, with their line breaks, and nothing else";

// The certificates in SELAH_DATABASE_CA, or undefined when it is unset or
// blank. Throws on anything else: Node would silently skip what it cannot read.
export function databaseCa(env: Env = process.env): string[] | undefined {
  const value = env.SELAH_DATABASE_CA?.trim();
  if (!value) return undefined;
  const blocks = value.match(BLOCK) ?? [];
  if (blocks.length === 0 || value.replace(BLOCK, "").trim()) throw new Error(NOT_PEM);
  try {
    for (const block of blocks) new X509Certificate(block);
  } catch {
    throw new Error(NOT_PEM);
  }
  return blocks;
}

// Whether `url` asks for sslmode=verify-full and for no other: postgres.js
// takes the last of several, so the first alone says nothing.
export function requiresVerifiedTls(url: string): boolean {
  try {
    const modes = new URL(url).searchParams.getAll("sslmode");
    return modes.length === 1 && modes[0] === "verify-full";
  } catch {
    return false;
  }
}

// What to give postgres.js beside `url`. Nothing, unless the URL says
// verify-full or SELAH_DATABASE_CA is set, which needs it to.
export function databaseTls(url: string, env: Env = process.env): { ssl?: ConnectionOptions } {
  const ca = databaseCa(env);
  const verified = requiresVerifiedTls(url);
  // An IPv6 address is in brackets in a URL, and not in a certificate.
  const host = verified ? new URL(url).hostname.replace(/^\[|\]$/g, "") : "";
  if (!host || host.includes("%")) {
    if (!ca) return {};
    throw new Error("SELAH_DATABASE_CA needs a database URL that names one host and ends in ?sslmode=verify-full");
  }
  return {
    ssl: {
      // Given certificates are the only ones trusted. Without them, Node's own
      // and NODE_EXTRA_CA_CERTS.
      ...(ca ? { ca } : {}),
      rejectUnauthorized: true,
      // Against the URL's host: left to itself, postgres.js has an IP address
      // checked against the name "localhost".
      checkServerIdentity: (_name, certificate) => {
        const error = checkServerIdentity(host, certificate) as (Error & { cert?: unknown }) | undefined;
        // Kept out of whatever logs the error.
        delete error?.cert;
        return error;
      },
    },
  };
}
