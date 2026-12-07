import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase/server";

// Mobile uses a bearer token; the web editor uses the existing Supabase cookie.
export async function getRequestUser(request: Request) {
  const authorization = request.headers.get("authorization");

  if (authorization) {
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return null;
    const client = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "",
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    const { data, error } = await client.auth.getUser(token);
    return error ? null : data.user;
  }

  const client = await createServerSupabaseClient();
  if (!client) return null;
  const { data, error } = await client.auth.getUser();
  return error ? null : data.user;
}
