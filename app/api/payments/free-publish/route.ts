import { NextResponse } from "next/server";
import { buildPublishedInvitationAssetPayload } from "@/lib/invitation-assets";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getMissingInvitationFields, tryNormalizeInvitationPayload } from "@/lib/supabase/invitation-payload";
import { getInvitationPricing } from "@/lib/payments/pricing";
import { ensureJsonRequest, readJsonBody } from "@/lib/supabase/public-write";

type FreePublishRequest = {
  invitationId?: string;
  payload?: unknown;
};

export async function POST(request: Request) {
  const user = await getRequestUser(request, true);
  const admin = createSupabaseAdminClient();

  if (!admin) {
    return NextResponse.json({ success: false, message: "서버 설정이 완료되지 않았습니다." }, { status: 503 });
  }

  if (!user) {
    return NextResponse.json({ success: false, message: "로그인이 필요합니다." }, { status: 401 });
  }

  if (!ensureJsonRequest(request)) {
    return NextResponse.json({ success: false, message: "JSON 요청만 허용됩니다." }, { status: 415 });
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return NextResponse.json({ success: false, message: json.message }, { status: 400 });
  }

  const body = json.body as FreePublishRequest | null;

  if (typeof body?.invitationId !== "string" || !body.invitationId || body.invitationId.length > 120) {
    return NextResponse.json({ success: false, message: "초대장 정보가 누락되었습니다." }, { status: 400 });
  }

  const { data: invitation, error } = await admin
    .from("invitations")
    .select("*")
    .eq("id", body.invitationId)
    .eq("user_id", user.id)
    .is("archived_at", null)
    .maybeSingle();

  if (error || !invitation || invitation.user_id !== user.id) {
    return NextResponse.json({ success: false, message: "초대장을 찾을 수 없습니다." }, { status: 404 });
  }

  if (invitation.status !== "draft" && invitation.status !== "published") {
    return NextResponse.json({ success: false, message: "현재 상태에서는 무료 발행을 사용할 수 없습니다." }, { status: 409 });
  }

  // A published paid invitation can only move through the paid entitlement flow.
  const original = tryNormalizeInvitationPayload(invitation.payload);
  const payload = tryNormalizeInvitationPayload(body.payload === undefined
    ? invitation.payload
    : { ...original, ...(typeof body.payload === "object" ? body.payload : {}), shareUrl: invitation.slug });
  if (!original || !payload) {
    return NextResponse.json({ success: false, message: "초대장 정보를 확인해 주세요." }, { status: 400 });
  }
  if (invitation.status === "published" && !getInvitationPricing(original).isFree) {
    return NextResponse.json({ success: false, message: "결제로 발행한 초대장은 무료 발행에서 수정할 수 없습니다." }, { status: 409 });
  }
  const missingFields = getMissingInvitationFields(payload);
  if (missingFields.length > 0) {
    return NextResponse.json({ success: false, message: "공개 발행에 필요한 정보를 확인해 주세요." }, { status: 400 });
  }

  const publishedPayload = buildPublishedInvitationAssetPayload(invitation.slug, payload);
  const pricing = getInvitationPricing(payload);

  if (!pricing.isFree) {
    return NextResponse.json({ success: false, message: "유료 항목이 포함되어 있어 무료 발행을 사용할 수 없습니다." }, { status: 409 });
  }

  const { data: published, error: updateError } = await admin
    .from("invitations")
    .update({
      payload: publishedPayload,
      title: payload.title,
      template_id: payload.templateId,
      status: "published",
      published_at: invitation.published_at ?? new Date().toISOString(),
      publication_environment: "production",
      repurchase_required: false,
      paid_payload_snapshot: payload
    })
    .eq("id", invitation.id)
    .eq("user_id", user.id)
    .eq("status", invitation.status)
    .eq("updated_at", invitation.updated_at)
    .is("archived_at", null)
    .select("id")
    .maybeSingle();

  if (updateError) {
    return NextResponse.json({ success: false, message: "무료 발행 처리에 실패했습니다." }, { status: 500 });
  }

  if (!published) {
    return NextResponse.json({ success: false, message: "초대장이 변경됐어요. 새로고침 후 다시 시도해 주세요." }, { status: 409 });
  }

  return NextResponse.json({ success: true, invitationId: invitation.id, slug: invitation.slug });
}
