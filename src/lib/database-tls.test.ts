import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { inspect } from "node:util";

import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { databaseCa, databaseTls, requiresVerifiedTls } from "./database-tls";

// postgres.js itself, against a server on this machine that does Postgres's TLS
// upgrade and nothing after it. The certificates are made here by `openssl`.

let directory: string;
const file = (name: string) => path.join(directory, name);
const pem = (name: string) => readFileSync(file(name), "utf8");
const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });

function authority(name: string): void {
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${name}`,
    "-keyout", file(`${name}.key`), "-out", file(`${name}.crt`));
}

// A server certificate for `san`, signed by the authority "ca".
function leaf(name: string, san: string): void {
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=database",
    "-keyout", file(`${name}.key`), "-out", file(`${name}.csr`));
  writeFileSync(file(`${name}.ext`), `subjectAltName=${san}\nextendedKeyUsage=serverAuth\n`);
  openssl("x509", "-req", "-in", file(`${name}.csr`), "-CA", file("ca.crt"), "-CAkey", file("ca.key"),
    "-CAcreateserial", "-days", "2", "-extfile", file(`${name}.ext`), "-out", file(`${name}.crt`));
}

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "selah-tls-"));
  authority("ca");
  authority("other");
  leaf("localhost", "DNS:localhost");
  leaf("address", "IP:127.0.0.1");
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// Connects with `env` to a server holding the certificate `name`. `sent` is
// whether the client got as far as sending anything inside TLS.
async function attempt(name: string | null, host: string, env: Record<string, string>, query = "?sslmode=verify-full") {
  let sent = false;
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      // "N": no TLS here.
      if (!name) return void socket.write("N");
      socket.write("S");
      const secure = new tls.TLSSocket(socket, { isServer: true, key: pem(`${name}.key`), cert: pem(`${name}.crt`) });
      secure.on("error", () => {});
      // Its first words are answered with a refusal, which ends the attempt.
      secure.once("data", () => {
        sent = true;
        const fields = Buffer.from("SFATAL\0C28000\0Mno further\0\0");
        const header = Buffer.from([0x45, 0, 0, 0, 0]);
        header.writeInt32BE(fields.length + 4, 1);
        secure.write(Buffer.concat([header, fields]));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `postgres://selah_app:not-to-be-printed@${host}:${(server.address() as net.AddressInfo).port}/db${query}`;
  const client = postgres(url, { ...databaseTls(url, env), max: 1, connect_timeout: 3 });
  let error: (Error & { code?: string }) | undefined;
  try {
    await client`select 1`;
  } catch (caught) {
    error = caught as Error;
  } finally {
    await client.end({ timeout: 0 });
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  return { sent, code: error?.code, printed: inspect(error) };
}

describe("the app's TLS to the database", () => {
  it("accepts the intended authority, by name and by address", async () => {
    const env = { SELAH_DATABASE_CA: pem("ca.crt") };
    expect((await attempt("localhost", "localhost", env)).sent).toBe(true);
    expect((await attempt("address", "127.0.0.1", env)).sent).toBe(true);
    // Among several, with the line endings of another system.
    const bundle = (pem("other.crt") + pem("ca.crt")).replaceAll("\n", "\r\n");
    expect((await attempt("localhost", "localhost", { SELAH_DATABASE_CA: bundle })).sent).toBe(true);
  });

  it("refuses another authority, and a server of an unknown one without it", async () => {
    for (const env of [{ SELAH_DATABASE_CA: pem("other.crt") }, {} as Record<string, string>]) {
      const result = await attempt("localhost", "localhost", env);
      expect(result.sent).toBe(false);
      expect(result.printed).toMatch(/certificate/i);
      expect(result.printed).not.toMatch(/not-to-be-printed|BEGIN CERTIFICATE/);
    }
  });

  it("refuses a certificate for another host, an address included", async () => {
    const env = { SELAH_DATABASE_CA: pem("ca.crt") };
    for (const [name, host] of [["address", "localhost"], ["localhost", "127.0.0.1"]]) {
      const result = await attempt(name, host, env);
      expect(result.sent).toBe(false);
      expect(result.code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
      // The peer's certificate is not carried into logs.
      expect(result.printed).not.toMatch(/fingerprint|pubkey|not-to-be-printed/);
    }
  });

  it("does not go on without TLS", async () => {
    const result = await attempt(null, "localhost", { SELAH_DATABASE_CA: pem("ca.crt") });
    expect(result.sent).toBe(false);
    expect(result.code).toBeDefined();
  });
});

describe("SELAH_DATABASE_CA", () => {
  const url = "postgres://selah_app:p@db.example:5432/postgres?sslmode=verify-full";

  it("leaves a connection that asks for no verification as it was", () => {
    expect(databaseTls("postgres://selah:selah@db:5432/selah", {})).toEqual({});
    expect(databaseTls("postgres://selah:selah@db:5432/selah?sslmode=require", { SELAH_DATABASE_CA: " " })).toEqual({});
  });

  it("keeps Node's own authorities when unset, and only the given ones when set", () => {
    expect(databaseTls(url, {}).ssl).not.toHaveProperty("ca");
    expect(databaseTls(url, { SELAH_DATABASE_CA: pem("ca.crt") }).ssl?.ca).toEqual([pem("ca.crt").trim()]);
  });

  it("is refused when it is not certificates and nothing else", () => {
    const certificate = pem("ca.crt");
    for (const value of [
      "/path/to/ca.crt",
      pem("ca.key"),
      certificate + pem("ca.key"),
      `${certificate}junk`,
      certificate.replaceAll("\n", "\\n"),
      "-----BEGIN CERTIFICATE-----\nbm90IG9uZQ==\n-----END CERTIFICATE-----",
    ]) {
      expect(() => databaseCa({ SELAH_DATABASE_CA: value })).toThrow(/^SELAH_DATABASE_CA must be[^\n]*nothing else$/);
    }
  });

  it("is refused with a URL that does not require verification", () => {
    for (const other of [
      "postgres://u:p@db/x",
      "postgres://u:p@db/x?sslmode=require",
      "postgres://u:p@db/x?sslmode=verify-full&sslmode=disable",
      "postgres://u:p@a:5432,b:5432/x?sslmode=verify-full",
      "postgres:///x?sslmode=verify-full",
    ]) {
      expect(() => databaseTls(other, { SELAH_DATABASE_CA: pem("ca.crt") })).toThrow(/^SELAH_DATABASE_CA needs/);
    }
    expect(requiresVerifiedTls("postgres://u:p@db/x?sslmode=verify-full&sslmode=disable")).toBe(false);
    expect(requiresVerifiedTls(url)).toBe(true);
  });
});
