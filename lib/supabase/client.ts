import { createBrowserClient } from '@supabase/ssr'
import { getSupabasePublicEnv, SHINHWA_SCHEMA } from '@/lib/supabase/supabasePublicEnv'

export function createClient() {
  const { url, key } = getSupabasePublicEnv()
  return createBrowserClient(url, key, { db: { schema: SHINHWA_SCHEMA } })
}
