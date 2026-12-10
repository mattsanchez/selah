import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { getMailer } from "@/lib/email";

// The stub transport covers sign-in itself. This covers what the stub skips:
// that an SMTP_URL still turns into a login, an envelope and a message.

type Received = { commands: string[]; data: string };

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

// A loopback server that accepts one message and records what it was sent.
async function smtpSink(): Promise<{ port: number; received: Received }> {
  const received: Received = { commands: [], data: "" };
  server = createServer((socket) => {
    let buffer = "";
    let inData = false;
    socket.setEncoding("utf8");
    socket.write("220 sink ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 queued\r\n");
          } else received.data += `${line}\n`;
          continue;
        }
        received.commands.push(line);
        if (line.startsWith("EHLO")) socket.write("250-sink\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH")) socket.write("235 ok\r\n");
        else if (line === "DATA") {
          inData = true;
          socket.write("354 go on\r\n");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { port: (server!.address() as AddressInfo).port, received };
}

describe("SMTP mail", () => {
  it("signs in with the URL's credentials and sends the message", async () => {
    const { port, received } = await smtpSink();
    const mailer = getMailer({
      transport: "smtp",
      url: `smtp://us%40er:p%3Aass@127.0.0.1:${port}`,
      from: "Selah <selah@example.org>",
    });

    await mailer!.send({
      to: "reader@example.com",
      subject: "Sign in to Selah",
      text: "Open this link to sign in.\n",
    });

    const login = Buffer.from("\0us@er\0p:ass").toString("base64");
    expect(received.commands).toContain(`AUTH PLAIN ${login}`);
    expect(received.commands).toContain("MAIL FROM:<selah@example.org>");
    expect(received.commands).toContain("RCPT TO:<reader@example.com>");
    expect(received.data).toContain("From: Selah <selah@example.org>\n");
    expect(received.data).toContain("To: reader@example.com\n");
    expect(received.data).toContain("Subject: Sign in to Selah\n");
    expect(received.data).toContain("Open this link to sign in.");
  });
});
