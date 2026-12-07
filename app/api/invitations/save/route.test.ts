import { beforeEach, describe, expect, it, vi } from "vitest";
const { adminMock, userMock } = vi.hoisted(() => ({ adminMock: vi.fn(), userMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdminClient: adminMock }));
vi.mock("@/lib/supabase/request-user", () => ({ getRequestUser: userMock }));
import { POST } from "./route";

const paidPayload = { mainImageUrl: "https://example.test/photo.jpg" };
function request(body: Record<string, unknown>) {
  return new Request("https://invitehub.test/api/invitations/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug: "our-wedding", status: "draft", payload: {}, ...body }) });
}
function client(options: { existing?: Record<string, unknown>; payment?: Record<string, unknown>; conflict?: boolean } = {}) {
  const writes: Array<Record<string, unknown>> = [];
  const updateFilters = new Map<string, unknown>();
  return {
    writes, updateFilters,
    from(table: string) {
      let mutation = false;
      const filters = new Map<string, unknown>();
      const q = {
        select() { return q; }, order() { return q; }, limit() { return q; }, gte() { return q; },
        eq(key: string, value: unknown) { filters.set(key, value); if (mutation) updateFilters.set(key, value); return q; },
        update(row: Record<string, unknown>) { mutation = true; writes.push(row); return q; },
        insert(row: Record<string, unknown>) { mutation = true; writes.push(row); return q; },
        async maybeSingle() {
          if (mutation) return { data: options.conflict ? null : { id: "invitation-1", slug: "our-wedding", status: writes.at(-1)?.status }, error: null };
          if (table === "payments") return { data: options.payment ?? null, error: null };
          const own = options.existing?.user_id === filters.get("user_id");
          return { data: own ? options.existing : null, error: null };
        }
      };
      return q;
    }
  };
}
function existing(overrides: Record<string, unknown> = {}) {
  return { id: "invitation-1", user_id: "user-1", slug: "our-wedding", status: "published", updated_at: "2026-01-01T00:00:00Z", published_at: "2026-01-01T00:00:00Z", payload: paidPayload, paid_payload_snapshot: paidPayload, repurchase_required: false, ...overrides };
}

describe("server-controlled invitation save", () => {
  beforeEach(() => { vi.clearAllMocks(); userMock.mockResolvedValue({ id: "user-1" }); });

  it("rejects unauthenticated saves", async () => {
    userMock.mockResolvedValue(null);
    expect((await POST(request({}))).status).toBe(401);
  });

  it("preserves draft payload extensions without accepting client payment fields", async () => {
    const db = client(); adminMock.mockReturnValue(db);
    expect((await POST(request({ payload: { customLayout: { version: 2 }, ...paidPayload } }))).status).toBe(200);
    expect(db.writes[0]).toMatchObject({ user_id: "user-1", status: "draft", repurchase_required: true, paid_payload_snapshot: null, payload: { customLayout: { version: 2 } } });
    expect((await POST(request({ paid_payload_snapshot: paidPayload }))).status).toBe(400);
    expect(db.writes).toHaveLength(1);
  });

  it("allows a new free invitation to publish through the server", async () => {
    const db = client(); adminMock.mockReturnValue(db);
    expect((await POST(request({ status: "published" }))).status).toBe(200);
    expect(db.writes[0]).toMatchObject({ status: "published", repurchase_required: false });
  });

  it("blocks new premium publishing without a verified payment", async () => {
    const db = client(); adminMock.mockReturnValue(db);
    expect((await POST(request({ status: "published", payload: paidPayload }))).status).toBe(409);
    expect(db.writes).toHaveLength(0);
  });

  it("does not let a different user save an existing invitation", async () => {
    const db = client({ existing: existing({ user_id: "another-user" }) }); adminMock.mockReturnValue(db);
    expect((await POST(request({ invitationId: "invitation-1" }))).status).toBe(404);
    expect(db.writes).toHaveLength(0);
  });

  it("preserves an existing paid snapshot when saving a draft", async () => {
    const db = client({ existing: existing() }); adminMock.mockReturnValue(db);
    expect((await POST(request({ invitationId: "invitation-1", payload: paidPayload }))).status).toBe(200);
    expect(db.writes[0]?.paid_payload_snapshot).toEqual(paidPayload);
    expect(db.updateFilters.get("user_id")).toBe("user-1");
    expect(db.updateFilters.get("updated_at")).toBe("2026-01-01T00:00:00Z");
  });

  it("allows a paid published edit only with a current paid record and covering snapshot", async () => {
    const db = client({ existing: existing(), payment: { status: "paid", provider: "apple_iap", ready_payload: { environment: "production" } } }); adminMock.mockReturnValue(db);
    expect((await POST(request({ invitationId: "invitation-1", status: "published", payload: { ...paidPayload, title: "Updated" } }))).status).toBe(200);
    expect(db.writes[0]).toMatchObject({ status: "published", title: "Updated" });
  });

  it("blocks paid re-publication when no paid record remains", async () => {
    const db = client({ existing: existing() }); adminMock.mockReturnValue(db);
    expect((await POST(request({ invitationId: "invitation-1", status: "published", payload: paidPayload }))).status).toBe(409);
    expect(db.writes).toHaveLength(0);
  });

  it("reports concurrent saves without falsely reporting success", async () => {
    const db = client({ existing: existing(), conflict: true }); adminMock.mockReturnValue(db);
    expect((await POST(request({ invitationId: "invitation-1" }))).status).toBe(409);
  });
});
