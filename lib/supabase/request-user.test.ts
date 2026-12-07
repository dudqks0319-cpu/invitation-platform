import { beforeEach, describe, expect, it, vi } from "vitest";
const { clientMock, cookieClientMock } = vi.hoisted(() => ({ clientMock: vi.fn(), cookieClientMock: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: clientMock }));
vi.mock("./server", () => ({ createServerSupabaseClient: cookieClientMock }));
import { getRequestUser } from "./request-user";

describe("invitation request authentication", () => {
  beforeEach(() => vi.clearAllMocks());
  it("validates mobile bearer tokens using getUser", async () => {
    const getUser = vi.fn().mockResolvedValue({ data: { user: { id: "owner" } }, error: null });
    clientMock.mockReturnValue({ auth: { getUser } });
    expect(await getRequestUser(new Request("https://example.test", { headers: { Authorization: "Bearer mobile-token" } }))).toEqual({ id: "owner" });
    expect(getUser).toHaveBeenCalledWith("mobile-token");
    expect(cookieClientMock).not.toHaveBeenCalled();
  });
  it("uses the existing cookie session for the web editor", async () => {
    cookieClientMock.mockResolvedValue({ auth: { getUser: async () => ({ data: { user: { id: "web-owner" } }, error: null }) } });
    expect(await getRequestUser(new Request("https://example.test"))).toEqual({ id: "web-owner" });
  });
  it("does not fall back to cookies when a bearer token is invalid", async () => {
    clientMock.mockReturnValue({ auth: { getUser: async () => ({ data: { user: null }, error: new Error("Invalid JWT") }) } });
    expect(await getRequestUser(new Request("https://example.test", { headers: { Authorization: "Bearer invalid" } }))).toBeNull();
    expect(cookieClientMock).not.toHaveBeenCalled();
  });
});
