import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export async function getRequestUser(request: Request, allowCookie = false) {
  const authorization = request.headers.get("authorization");
  if (authorization !== null) {
    const credential = /^Bearer ([^\s]{1,8192})$/i.exec(authorization)?.[1];
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!credential || !url || !key) return null;

    const client = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data, error } = await client.auth.getUser(credential);
    return error ? null : data.user;
  }

  if (!allowCookie) return null;
  const client = await createServerSupabaseClient();
  if (!client) return null;

  const { data, error } = await client.auth.getUser();
  return error ? null : data.user;
}
