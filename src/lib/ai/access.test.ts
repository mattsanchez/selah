import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Owner } from "@/lib/auth/owner";

import { createStubProvider } from "./stub";

const mocks = vi.hoisted(() => ({ getOwner: vi.fn(), loadAiProvider: vi.fn(), isInstallOwner: vi.fn() }));

vi.mock("@/lib/auth/owner", () => ({ getOwner: mocks.getOwner }));
vi.mock("@/lib/owner", () => ({ isInstallOwner: mocks.isInstallOwner }));
vi.mock("@/db/app", () => ({ loginDb: () => ({}) }));
vi.mock("./load", () => ({ loadAiProvider: mocks.loadAiProvider }));

const { askProviderFor, searchProvider } = await import("./access");

const provider = createStubProvider();
const OWNER = { id: "owner", email: "o@example.org" } as unknown as Owner;
const MEMBER = { id: "member", email: "m@example.org" } as unknown as Owner;

beforeEach(() => {
  mocks.getOwner.mockReset().mockResolvedValue(null);
  mocks.loadAiProvider.mockReset().mockResolvedValue(provider);
  mocks.isInstallOwner.mockReset().mockResolvedValue(true);
});
afterEach(() => vi.unstubAllEnvs());

describe("searchProvider", () => {
  it("gives a hosted install's visitors keyword search alone, and never reads the keys for them", async () => {
    vi.stubEnv("SELAH_HOSTED", "1");
    expect(await searchProvider()).toBeUndefined();
    expect(mocks.loadAiProvider).not.toHaveBeenCalled();
  });

  it("searches by meaning for anyone signed in to a hosted install", async () => {
    vi.stubEnv("SELAH_HOSTED", "1");
    mocks.getOwner.mockResolvedValue(MEMBER);
    expect(await searchProvider()).toBe(provider);
  });

  it("leaves an install that is not hosted as it was", async () => {
    vi.stubEnv("SELAH_HOSTED", "");
    expect(await searchProvider()).toBe(provider);
    expect(mocks.getOwner).not.toHaveBeenCalled();
  });
});

describe("askProviderFor", () => {
  it("is the install owner's alone", async () => {
    expect(await askProviderFor(null)).toBeNull();
    expect(await askProviderFor(OWNER)).toBe(provider);
    mocks.isInstallOwner.mockResolvedValue(false);
    mocks.loadAiProvider.mockClear();
    expect(await askProviderFor(MEMBER)).toBeNull();
    expect(mocks.loadAiProvider).not.toHaveBeenCalled();
  });

  it("is null where no provider can answer", async () => {
    mocks.loadAiProvider.mockResolvedValue({ ...provider, answerModel: null });
    expect(await askProviderFor(OWNER)).toBeNull();
  });
});
