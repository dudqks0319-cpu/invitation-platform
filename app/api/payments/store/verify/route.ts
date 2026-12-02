import { NextResponse } from "next/server";
import { z } from "zod";
import {
  isAppleStoreVerificationEnabled,
  isGooglePlayVerificationEnabled
} from "@/lib/env";
import { verifyAppleTransaction } from "@/lib/payments/apple-store";
import { verifyGooglePlayPurchase } from "@/lib/payments/google-play";
import { consumeRateLimit } from "@/lib/rate-limit";
import { getInvitationPricing } from "@/lib/payments/pricing";
import {
  getStoreProviderReference,
  isAllowedStoreProductId,
  sanitizeStoreVerification
} from "@/lib/payments/store-entitlements";
import { buildPublishedInvitationAssetPayload, getStoredInvitationAssetPaths, isOwnedInvitationAsset } from "@/lib/invitation-assets";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getRequestUser } from "@/lib/supabase/request-user";
import { getMissingInvitationFields, tryNormalizeInvitationPayload } from "@/lib/supabase/invitation-payload";
import { ensureJsonRequest, readJsonBody } from "@/lib/supabase/public-write";

const storeVerifySchema = z.object({
  provider: z.enum(["apple_iap", "google_play"]),
  productId: z.string().trim().min(1).max(120),
  invitationId: z.string().trim().min(1).max(120),
  purchaseToken: z.string().trim().min(1).max(4096).optional(),
  receiptData: z.string().trim().min(1).max(65536).optional(),
  transactionId: z.string().trim().min(1).max(512).optional(),
  environment: z.enum(["sandbox", "production"]).optional()
});

export async function POST(request: Request) {
  const admin = createSupabaseAdminClient();
  const user = await getRequestUser(request);

  if (!user || user.is_anonymous) {
    return NextResponse.json({ success: false, message: "로그인이 필요합니다." }, { status: 401 });
  }

  if (!admin) {
    return NextResponse.json({ success: false, message: "스토어 결제 서버 설정이 완료되지 않았습니다." }, { status: 503 });
  }

  if (!ensureJsonRequest(request)) {
    return NextResponse.json({ success: false, message: "JSON 요청만 허용됩니다." }, { status: 415 });
  }

  const json = await readJsonBody(request, 80 * 1024);
  if (!json.ok) {
    return NextResponse.json({ success: false, message: json.message }, { status: 400 });
  }

  const parsed = storeVerifySchema.safeParse(json.body);
  if (!parsed.success) {
    return NextResponse.json({ success: false, message: "스토어 결제 검증 정보가 누락되었습니다." }, { status: 400 });
  }

  const body = parsed.data;

  if (!isAllowedStoreProductId(body.provider, body.productId)) {
    return NextResponse.json({ success: false, message: "허용되지 않은 스토어 상품입니다." }, { status: 400 });
  }

  const { data: invitation, error: invitationError } = await admin
    .from("invitations")
    .select("*")
    .eq("id", body.invitationId)
    .eq("user_id", user.id)
    .is("archived_at", null)
    .maybeSingle();

  if (invitationError || !invitation) {
    return NextResponse.json({ success: false, message: "초대장을 찾을 수 없습니다." }, { status: 404 });
  }

  if (invitation.user_id !== user.id) {
    return NextResponse.json({ success: false, message: "초대장을 찾을 수 없습니다." }, { status: 404 });
  }

  if (invitation.status !== "draft" && invitation.status !== "published") {
    return NextResponse.json({ success: false, message: "현재 상태에서는 구매로 발행할 수 없습니다." }, { status: 409 });
  }

  const normalizedPayload = tryNormalizeInvitationPayload(invitation.payload);
  if (!normalizedPayload || getMissingInvitationFields(normalizedPayload).length > 0 ||
    getStoredInvitationAssetPaths(normalizedPayload).some((path) => !isOwnedInvitationAsset(path, user.id))) {
    return NextResponse.json({ success: false, message: "초대장 또는 사진 정보를 확인해 주세요." }, { status: 400 });
  }
  const publishedPayload = buildPublishedInvitationAssetPayload(invitation.slug, normalizedPayload);
  const pricing = getInvitationPricing(normalizedPayload);

  if (pricing.isFree) {
    return NextResponse.json(
      { success: false, message: "무료 구성은 스토어 검증이 아니라 무료 발행 경로를 사용해야 합니다." },
      { status: 409 }
    );
  }

  if (body.provider === "apple_iap" && body.environment === "sandbox") {
    return NextResponse.json({ success: false, message: "Sandbox 거래에는 운영 발행권이 부여되지 않습니다." }, { status: 409 });
  }

  for (const [key, limit] of [[`store_verify:user:${user.id}`, 10], ["store_verify:global", 120]] as const) {
    const result = await consumeRateLimit({ admin, key, limit, windowMs: 60_000 });
    if (!result.ok) return NextResponse.json({ success: false, message: "요청 한도를 확인하지 못했습니다." }, { status: 503 });
    if (!result.allowed) return NextResponse.json({ success: false, message: "잠시 후 다시 시도해 주세요." }, { status: 429 });
  }

  let verification: Record<string, unknown>;

  if (body.provider === "apple_iap") {
    if (!body.transactionId) {
      return NextResponse.json({ success: false, message: "Apple 거래 ID가 필요합니다." }, { status: 400 });
    }

    if (!isAppleStoreVerificationEnabled()) {
      return NextResponse.json({ success: false, message: "Apple 영수증 검증 서버 설정이 완료되지 않았습니다." }, { status: 503 });
    }

    try {
      verification = await verifyAppleTransaction({
        transactionId: body.transactionId,
        productId: body.productId
      }) as Record<string, unknown>;
    } catch {
      return NextResponse.json(
        { success: false, message: "Apple 운영 거래를 확인하지 못했습니다." },
        { status: 400 }
      );
    }
  } else {
    if (!body.purchaseToken) {
      return NextResponse.json({ success: false, message: "Google Play 결제 검증에는 purchaseToken이 필요합니다." }, { status: 400 });
    }

    if (!isGooglePlayVerificationEnabled()) {
      return NextResponse.json({ success: false, message: "Google Play 영수증 검증 서버 설정이 완료되지 않았습니다." }, { status: 503 });
    }

    try {
      verification = await verifyGooglePlayPurchase({
        productId: body.productId,
        purchaseToken: body.purchaseToken
      }) as Record<string, unknown>;
    } catch {
      return NextResponse.json(
        { success: false, message: "Google Play 운영 거래를 확인하지 못했습니다." },
        { status: 400 }
      );
    }
  }

  if (verification.environment !== "production") {
    return NextResponse.json({ success: false, message: "운영 거래만 발행권을 받을 수 있습니다." }, { status: 409 });
  }

  const sanitizedVerification = { ...sanitizeStoreVerification(body.provider, verification), environment: "production" };
  const providerReference = getStoreProviderReference(body.provider, verification);
  if (!providerReference) {
    return NextResponse.json({ success: false, message: "거래 식별 정보를 확인하지 못했습니다." }, { status: 400 });
  }

  const { data: status, error: publishError } = await admin.rpc("publish_verified_store_invitation", {
    p_invitation_id: invitation.id,
    p_user_id: user.id,
    p_updated_at: invitation.updated_at,
    p_provider: body.provider,
    p_order_id: `${body.provider}:${providerReference}`,
    p_provider_reference: providerReference,
    p_amount: pricing.amount,
    p_buyer_name: (typeof user.user_metadata?.full_name === "string" && user.user_metadata.full_name) || user.email || "앱 사용자",
    p_buyer_email: user.email || "unknown@invitehub.local",
    p_buyer_phone: user.phone || "",
    p_verification: sanitizedVerification,
    p_published_payload: publishedPayload,
    p_paid_snapshot: normalizedPayload
  });

  if (publishError) {
    return NextResponse.json({ success: false, message: "결제와 발행을 처리하지 못했습니다." }, { status: 500 });
  }

  if (status !== "published") {
    return NextResponse.json({ success: false, message: "초대장 또는 거래 상태가 변경되어 발행하지 못했습니다." }, { status: 409 });
  }

  return NextResponse.json({
    success: true,
    invitationId: invitation.id,
    slug: invitation.slug,
    verification: sanitizedVerification
  });
}
