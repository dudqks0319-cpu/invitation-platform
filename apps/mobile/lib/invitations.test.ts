import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyInvitationDraft } from "./invitation-shared";
import { getPublishAccess } from "./publish-access";
import { getMobileInvitationPricing } from "./payments/pricing";

const fromMock = vi.fn();
const getSessionMock = vi.fn();

vi.mock("./supabase", () => ({
  supabase: {
    from: fromMock,
    auth: { getSession: getSessionMock }
  }
}));

vi.mock("./share", () => ({
  getPublicInvitationUrl: (slug: string) => `https://invitehub.co.kr/i/${slug}`
}));

function createPayload() {
  return createEmptyInvitationDraft("owner-1").payload;
}

describe("mobile publish pricing gate", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    fromMock.mockReset();
    getSessionMock.mockResolvedValue({ data: { session: { access_token: "mobile-token" } } });
  });

  it("still requires core fields before direct publish even when pricing is free", () => {
    const payload = createPayload();
    const access = getPublishAccess(payload);

    expect(getMobileInvitationPricing(payload).isFree).toBe(true);
    expect(access.canPublishDirectly).toBe(false);
    expect(access.missingFields).toContain("행사 일시");
  });

  it("blocks direct publish when paid add-ons are present", () => {
    const payload = createPayload();
    payload.title = "우리 결혼합니다";
    payload.eventDateTime = "2026-05-23T14:00";
    payload.venueName = "더파인 웨딩홀";
    payload.venueAddress = "서울 강남구";
    payload.eventData.groom.name = "민준";
    payload.eventData.bride.name = "수아";
    payload.photos.mainUri = "https://cdn.invitehub.co.kr/main.jpg";

    const pricing = getMobileInvitationPricing(payload);
    const access = getPublishAccess(payload);

    expect(pricing.amount).toBe(3300);
    expect(access.canPublishDirectly).toBe(false);
    expect(access.paidItems).toContain("사진 포함 발행권");
  });

  it("rejects paid drafts before saving a published invitation", async () => {
    const { saveDraftToSupabase } = await import("./invitations");
    const draft = createEmptyInvitationDraft("owner-1");
    draft.payload.title = "우리 결혼합니다";
    draft.payload.eventDateTime = "2026-05-23T14:00";
    draft.payload.venueName = "더파인 웨딩홀";
    draft.payload.venueAddress = "서울 강남구";
    draft.payload.eventData.groom.name = "민준";
    draft.payload.eventData.bride.name = "수아";
    draft.payload.photos.mainUri = "https://cdn.invitehub.co.kr/main.jpg";

    await expect(saveDraftToSupabase(draft, "owner-1", "published")).rejects.toThrow(
      "유료 옵션이 포함되어 있어 스토어 결제를 완료해야 공개할 수 있습니다."
    );
    expect(fromMock).not.toHaveBeenCalled();
  });
  it("saves a free published invitation through the authenticated server API", async () => {
    const { saveDraftToSupabase } = await import("./invitations");
    const draft = createEmptyInvitationDraft("owner-1");
    draft.payload.title = "우리 결혼합니다";
    draft.payload.eventDateTime = "2026-05-23T14:00";
    draft.payload.venueName = "더파인 웨딩홀";
    draft.payload.venueAddress = "서울 강남구";
    draft.payload.eventData.groom.name = "민준";
    draft.payload.eventData.bride.name = "수아";
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, invitation: { id: "saved-id", slug: "saved-slug", status: "published" } }) });
    vi.stubGlobal("fetch", fetchMock);
    const result = await saveDraftToSupabase(draft, "owner-1", "published");
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/invitations/save");
    expect(fetchMock.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer mobile-token");
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({ status: "published", payload: { groomName: "민준" } });
    expect(result.serverId).toBe("saved-id");
    expect(result.publicUrl).toContain("saved-slug");
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("keeps server save failures visible instead of writing directly around the guard", async () => {
    const { saveDraftToSupabase } = await import("./invitations");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: async () => ({ success: false, message: "동시 수정 충돌" }) }));
    await expect(saveDraftToSupabase(createEmptyInvitationDraft("owner-1"), "owner-1")).rejects.toThrow("동시 수정 충돌");
    expect(fromMock).not.toHaveBeenCalled();
  });

});

