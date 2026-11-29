// Runs once when the server starts, before it answers anything.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { refuseUnsafeCredentials } = await import("./instrumentation-node");
    await refuseUnsafeCredentials();
  }
}
