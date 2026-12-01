import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSetupToken } from "./secrets";
import { announceSetupToken } from "./setup-token-notice";

vi.mock("./secrets", () => ({ getSetupToken: vi.fn() }));

const FAKE_TOKEN = "fake-setup-token-for-tests";
const globalForNotice = globalThis as typeof globalThis & { selahSetupTokenShown?: boolean };

describe("announceSetupToken", () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete globalForNotice.selahSetupTokenShown;
    vi.stubEnv("SELAH_SETUP_TOKEN_SHOWN", "");
    vi.stubEnv("SELAH_SETUP_TOKEN", "");
    vi.mocked(getSetupToken).mockReturnValue(FAKE_TOKEN);
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    delete globalForNotice.selahSetupTokenShown;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("prints the setup token", () => {
    announceSetupToken();

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(FAKE_TOKEN);
  });

  it("prints it only once per process", () => {
    announceSetupToken();
    announceSetupToken();

    expect(log).toHaveBeenCalledTimes(1);
    expect(globalForNotice.selahSetupTokenShown).toBe(true);
  });

  it("prints nothing when the entry point already showed it", () => {
    vi.stubEnv("SELAH_SETUP_TOKEN_SHOWN", "1");

    announceSetupToken();

    expect(log).not.toHaveBeenCalled();
  });

  it("prints nothing when the token is set in the environment", () => {
    vi.stubEnv("SELAH_SETUP_TOKEN", "operator-chosen-fake-token");

    announceSetupToken();

    expect(log).not.toHaveBeenCalled();
  });

  it("still prints when SELAH_SETUP_TOKEN is blank or whitespace", () => {
    vi.stubEnv("SELAH_SETUP_TOKEN", "   ");

    announceSetupToken();

    expect(log).toHaveBeenCalledTimes(1);
  });
});
