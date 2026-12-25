-- M3 additive schema, server-authoritative app_settings, and rate-limit buckets
-- Contract: docs/contract.md (MAU-28 / MAU-32)

ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS voting_deadline_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz NULL;

CREATE TABLE IF NOT EXISTS public.app_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  action text NOT NULL,
  bucket_key text NOT NULL,
  window_start timestamptz NOT NULL,
  hit_count integer NOT NULL DEFAULT 1 CHECK (hit_count >= 1),
  PRIMARY KEY (action, bucket_key)
);

-- Strict Row-Level Security: deny all direct access for anon & authenticated
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_settings FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS deny_direct_app_settings ON public.app_settings;
CREATE POLICY deny_direct_app_settings ON public.app_settings
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_limit_buckets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS deny_direct_rate_limit_buckets ON public.rate_limit_buckets;
CREATE POLICY deny_direct_rate_limit_buckets ON public.rate_limit_buckets
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

-- Seed server-authoritative defaults (room expiry OFF by default)
INSERT INTO public.app_settings (key, value)
VALUES
  ('room_expiry_enabled', 'false'),
  ('room_expiry_ttl_hours', '168'),
  ('max_voters_per_round', '50'),
  ('max_deadline_hours', '168'),
  ('create_room_rate_limit_per_min', '30')
ON CONFLICT (key) DO NOTHING;
