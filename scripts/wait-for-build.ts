// The fixture server builds the app before it listens, so once it answers
// there is a build to serve.
export async function waitForBuild(timeoutMs = 170_000): Promise<void> {
  const port = Number(process.env.E2E_PORT || 3000);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/health`);
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`No server on port ${port}; start it with \`pnpm e2e:serve\`.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}
