import { NextResponse } from "next/server";
import { z } from "zod";
import { buildPublishedInvitationAssetPayload } from "@/lib/invitation-assets";
import { getInvitationPricing } from "@/lib/payments/pricing";
import { isAppleEnvironmentAllowed } from "@/lib/payments/store-environment";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { normalizeInvitationPayload } from "@/lib/supabase/invitation-payload";
import { getRequestUser } from "@/lib/supabase/request-user";
import { ensureJsonRequest, readJsonBody } from "@/lib/supabase/public-write";

const saveSchema = z.object({
  invitationId: z.string().trim().min(1).max(120).optional(),
  slug: z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9가-힣_-]+$/),
  status: z.enum(["draft", "published"]),
  payload: z.record(z.unknown())
}).strict();

export async function POST(request: Request) {
  const user = await getRequestUser(request);
  if (!user) return NextResponse.json({ success: false, message: "로그인이 필요합니다." }, { status: 401 });
  const admin = createSupabaseAdminClient();
  if (!admin) return NextResponse.json({ success: false, message: "서버 설정이 완료되지 않았습니다." }, { status: 503 });
  if (!ensureJsonRequest(request)) return NextResponse.json({ success: false, message: "JSON 요청만 허용됩니다." }, { status: 415 });
  const json = await readJsonBody(request, 1024 * 1024);
  if (!json.ok) return NextResponse.json({ success: false, message: json.message }, { status: 400 });
  const parsed = saveSchema.safeParse(json.body);
  if (!parsed.success) return NextResponse.json({ success: false, message: "초대장 저장 정보를 확인해 주세요." }, { status: 400 });
  const body = parsed.data;

  const { data: existing, error: lookupError } = body.invitationId
    ? await admin.from("invitations").select("*").eq("id", body.invitationId).eq("user_id", user.id).maybeSingle()
    : { data: null, error: null };
  if (body.invitationId && (lookupError || !existing)) {
    return NextResponse.json({ success: false, message: "초대장을 찾을 수 없습니다." }, { status: 404 });
  }

  let payload: ReturnType<typeof normalizeInvitationPayload>;
  try {
    payload = normalizeInvitationPayload(body.payload);
  } catch {
    return NextResponse.json({ success: false, message: "초대장 내용을 확인해 주세요." }, { status: 400 });
  }
  const pricing = getInvitationPricing(payload);
  // Only the database's verified snapshot can establish an existing paid right.
  const paidSnapshot = existing?.paid_payload_snapshot
    ? normalizeInvitationPayload(existing.paid_payload_snapshot)
    : null;
  const snapshotCoversPrice = paidSnapshot && getInvitationPricing(paidSnapshot).amount >= pricing.amount;
  const repurchaseRequired = !pricing.isFree && !snapshotCoversPrice;

  if (body.status === "published" && !pricing.isFree) {
    if (!existing || !snapshotCoversPrice || existing.repurchase_required) {
      return NextResponse.json({ success: false, message: "유료 옵션은 스토어 결제를 완료한 뒤 발행할 수 있습니다." }, { status: 409 });
    }
    const { data: payment, error: paymentError } = await admin.from("payments")
      .select("status,provider,ready_payload")
      .eq("invitation_id", existing.id).eq("user_id", user.id)
      .eq("status", "paid").gte("amount", pricing.amount)
      .order("approved_at", { ascending: false }).limit(1).maybeSingle();
    if (paymentError || !payment ||
      (payment.provider === "apple_iap" && !isAppleEnvironmentAllowed(payment.ready_payload?.environment, user.id))) {
      return NextResponse.json({ success: false, message: "유효한 결제 내역을 확인하지 못했습니다." }, { status: 409 });
    }
  }

  const slug = body.slug;
  const storedPayload = { ...body.payload, ...payload, shareUrl: slug };
  const row = {
    user_id: user.id,
    slug,
    title: payload.title,
    category: payload.category,
    template_id: payload.templateId,
    status: body.status,
    payload: body.status === "published" ? buildPublishedInvitationAssetPayload(slug, storedPayload) : storedPayload,
    repurchase_required: repurchaseRequired,
    paid_payload_snapshot: body.status === "published" ? storedPayload : (existing?.paid_payload_snapshot ?? null),
    published_at: body.status === "published" ? (existing?.published_at ?? new Date().toISOString()) : null
  };
  const query = existing
    ? admin.from("invitations").update(row).eq("id", existing.id).eq("user_id", user.id).eq("updated_at", existing.updated_at)
    : admin.from("invitations").insert(row);
  const { data, error } = await query.select("id,slug,status").maybeSingle();
  if (error) return NextResponse.json({ success: false, message: "초대장을 저장하지 못했습니다." }, { status: 500 });
  if (!data) return NextResponse.json({ success: false, message: "다른 변경이 먼저 저장되었습니다. 새로 불러온 뒤 다시 시도해 주세요." }, { status: 409 });
  return NextResponse.json({ success: true, invitation: data });
}
