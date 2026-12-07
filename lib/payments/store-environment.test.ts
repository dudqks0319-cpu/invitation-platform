import { afterEach, describe, expect, it, vi } from "vitest";
import { isAppleEnvironmentAllowed } from "./store-environment";

describe("sandbox publishing authorization", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("accepts production but denies sandbox and unknown environments by default", () => {
    vi.stubEnv("APPLE_ALLOW_SANDBOX_PURCHASES", "false");
    expect(isAppleEnvironmentAllowed("production", "user-1")).toBe(true);
    expect(isAppleEnvironmentAllowed("sandbox", "user-1")).toBe(false);
    expect(isAppleEnvironmentAllowed(undefined, "user-1")).toBe(false);
  });

  it("requires both the server flag and an explicitly listed tester", () => {
    vi.stubEnv("APPLE_ALLOW_SANDBOX_PURCHASES", "true");
    vi.stubEnv("APPLE_SANDBOX_TEST_USER_IDS", " user-1, user-2 ");
    expect(isAppleEnvironmentAllowed("sandbox", "user-1")).toBe(true);
    expect(isAppleEnvironmentAllowed("sandbox", "unlisted")).toBe(false);
    vi.stubEnv("APPLE_ALLOW_SANDBOX_PURCHASES", "false");
    expect(isAppleEnvironmentAllowed("sandbox", "user-1")).toBe(false);
  });
});
