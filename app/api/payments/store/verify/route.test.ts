import { beforeEach, describe, expect, it, vi } from "vitest";

const { getRequestUser, getAdmin, verifyApple, verifyGoogle, consumeRateLimit } = vi.hoisted(() => ({
  getRequestUser: vi.fn(),
  getAdmin: vi.fn(),
  verifyApple: vi.fn(),
  verifyGoogle: vi.fn(),
  consumeRateLimit: vi.fn()
}));
vi.mock("@/lib/supabase/request-user", () => ({ getRequestUser }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdminClient: getAdmin }));
vi.mock("@/lib/payments/apple-store", () => ({ verifyAppleTransaction: verifyApple }));
vi.mock("@/lib/payments/google-play", () => ({ verifyGooglePlayPurchase: verifyGoogle }));
vi.mock("@/lib/rate-limit", () => ({ consumeRateLimit }));
vi.mock("@/lib/env", () => ({
  isAppleStoreVerificationEnabled: () => true,
  isGooglePlayVerificationEnabled: () => true
}));

import { POST } from "@/app/api/payments/store/verify/route";

const validPayload = {
  title: "Wedding", eventDateTime: "2026-12-23", venueName: "Hall", venueAddress: "Seoul",
  groomName: "Groom", brideName: "Bride"
};

function request(patch: Record<string, unknown> = {}, json = true) {
  return new Request("https://invitehub.test/api/payments/store/verify", {
    method: "POST",
    headers: { "Content-Type": json ? "application/json" : "text/plain" },
    body: JSON.stringify({
      provider: "apple_iap", productId: "publish.credit.ios", invitationId: "fixture-invitation",
      transactionId: "200000000000001", ...patch
    })
  });
}

function useInvitation(options: { owner?: string; photo?: string; result?: string } = {}) {
  const userId = options.owner ?? "owner";
  const photo = options.photo ?? "owner/main.jpg";
  const eqValues = new Map<string, string>();
  const read = {
    select: () => read,
    eq: (key: string, value: string) => {
      eqValues.set(key, value);
      return read;
    },
    is: () => read,
    maybeSingle: async () => ({
      data: eqValues.get("user_id") !== userId ? null : {
        user_id: userId,
        id: "fixture-invitation",
        slug: "fixture-slug",
        status: "draft",
        updated_at: "2026-12-02T00:00:00Z",
        payload: { ...validPayload, mainImagePath: photo }
      },
      error: null
    })
  };
  const rpc = vi.fn(async () => ({ data: options.result ?? "published", error: null }));
  getAdmin.mockReturnValue({ from: () => read, rpc });
  return rpc;
}

describe("store verification trusts only the production provider and server publication operation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRequestUser.mockResolvedValue({ id: "owner", email: "owner@example.invalid" });
    consumeRateLimit.mockResolvedValue({ ok: true, allowed: true });
    verifyApple.mockResolvedValue({
      environment: "production", productId: "publish.credit.ios", transactionId: "200000000000001"
    });
  });

  it("requires a verified non-guest user", async () => {
    getRequestUser.mockResolvedValue({ id: "owner", is_anonymous: true });
    expect((await POST(request())).status).toBe(401);
    expect(verifyApple).not.toHaveBeenCalled();
  });

  it("passes the owner, draft revision, and production result to the server-only database operation", async () => {
    const rpc = useInvitation();
    expect((await POST(request())).status).toBe(200);
    expect(verifyApple).toHaveBeenCalledWith({
      productId: "publish.credit.ios", transactionId: "200000000000001"
    });
    expect(rpc).toHaveBeenCalledWith("publish_verified_store_invitation", expect.objectContaining({
      p_user_id: "owner",
      p_invitation_id: "fixture-invitation",
      p_updated_at: "2026-12-02T00:00:00Z",
      p_order_id: "apple_iap:200000000000001",
      p_verification: expect.objectContaining({ environment: "production" })
    }));
  });

  it("rejects the Sandbox request before lookup or database writes", async () => {
    const rpc = useInvitation();
    expect((await POST(request({ environment: "sandbox" }))).status).toBe(409);
    expect(verifyApple).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses a non-production provider result even when the request said production", async () => {
    const rpc = useInvitation();
    verifyApple.mockResolvedValue({ environment: "sandbox" });
    expect((await POST(request({ environment: "production" }))).status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["other owner", { owner: "another-user" }, 404],
    ["free draft", { photo: "" }, 409],
    ["foreign photo", { photo: "another-user/main.jpg" }, 400]
  ] as const)("rejects a %s before the provider operation", async (_label, options, code) => {
    const rpc = useInvitation(options);
    expect((await POST(request())).status).toBe(code);
    expect(verifyApple).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("requires a bounded quota before contacting the provider", async () => {
    const rpc = useInvitation();
    consumeRateLimit.mockResolvedValue({ ok: false });
    expect((await POST(request())).status).toBe(503);
    expect(verifyApple).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses a receipt already bound to other publication state", async () => {
    useInvitation({ result: "receipt_unavailable" });
    expect((await POST(request())).status).toBe(409);
  });

  it("fails fast for unapproved products, invalid body, and other content types", async () => {
    useInvitation();
    expect((await POST(request({ productId: "unapproved" }))).status).toBe(400);
    expect((await POST(request({ invitationId: "" }))).status).toBe(400);
    expect((await POST(request({}, false))).status).toBe(415);
    expect(verifyApple).not.toHaveBeenCalled();
  });
});
