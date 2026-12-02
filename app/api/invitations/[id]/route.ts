import { NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getRequestUser } from "@/lib/supabase/request-user";

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getRequestUser(request);
  if (!user) return NextResponse.json({ success: false }, { status: 401 });

  const admin = createSupabaseAdminClient();
  if (!admin) return NextResponse.json({ success: false }, { status: 503 });

  const { id } = await context.params;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ success: false }, { status: 400 });
  }

  // Keep the payment reference so that removing an invitation cannot release a receipt.
  const { data: invitation, error } = await admin
    .from("invitations")
    .update({ archived_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", user.id)
    .is("archived_at", null)
    .select("id")
    .maybeSingle();

  if (error) return NextResponse.json({ success: false }, { status: 500 });
  if (!invitation) return NextResponse.json({ success: false }, { status: 404 });
  return NextResponse.json({ success: true });
}
