-- M3 internal helper functions (revoked from PUBLIC, anon, authenticated)

CREATE OR REPLACE FUNCTION public._get_setting_bool(
  p_key text,
  p_default boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_val text;
BEGIN
  SELECT s.value
  INTO v_val
  FROM public.app_settings s
  WHERE s.key = p_key;

  IF v_val IS NULL THEN
    RETURN p_default;
  END IF;

  RETURN lower(trim(v_val)) = 'true';
END;
$fn$;

CREATE OR REPLACE FUNCTION public._get_setting_int(
  p_key text,
  p_default integer
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_val text;
BEGIN
  SELECT s.value
  INTO v_val
  FROM public.app_settings s
  WHERE s.key = p_key;

  IF v_val IS NULL OR trim(v_val) !~ '^[0-9]+$' THEN
    RETURN p_default;
  END IF;

  RETURN trim(v_val)::integer;
END;
$fn$;

CREATE OR REPLACE FUNCTION public._is_room_expired(p_room public.rooms)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF NOT public._get_setting_bool('room_expiry_enabled', false) THEN
    RETURN false;
  END IF;
  RETURN p_room.expires_at IS NOT NULL AND now() >= p_room.expires_at;
END;
$fn$;

CREATE OR REPLACE FUNCTION public._check_rate_limit(
  p_action text,
  p_limit_per_min integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_headers_raw text;
  v_headers jsonb;
  v_client_ip text;
  v_bucket_key text;
  v_window timestamptz;
  v_hits integer;
BEGIN
  IF p_limit_per_min IS NULL OR p_limit_per_min <= 0 THEN
    RETURN;
  END IF;

  v_headers_raw := nullif(trim(coalesce(current_setting('request.headers', true), '')), '');
  IF v_headers_raw IS NOT NULL THEN
    BEGIN
      v_headers := v_headers_raw::jsonb;
      v_client_ip := nullif(
        trim(
          split_part(
            coalesce(
              v_headers->>'cf-connecting-ip',
              v_headers->>'x-forwarded-for',
              v_headers->>'x-real-ip',
              ''
            ),
            ',',
            1
          )
        ),
        ''
      );
    EXCEPTION WHEN others THEN
      v_client_ip := NULL;
    END;
  END IF;

  v_bucket_key := public._hash_token(coalesce(v_client_ip, 'global:' || p_action));
  v_window := date_trunc('minute', now());

  INSERT INTO public.rate_limit_buckets (action, bucket_key, window_start, hit_count)
  VALUES (p_action, v_bucket_key, v_window, 1)
  ON CONFLICT (action, bucket_key) DO UPDATE
  SET
    hit_count = CASE
      WHEN public.rate_limit_buckets.window_start < v_window THEN 1
      ELSE public.rate_limit_buckets.hit_count + 1
    END,
    window_start = CASE
      WHEN public.rate_limit_buckets.window_start < v_window THEN v_window
      ELSE public.rate_limit_buckets.window_start
    END
  RETURNING hit_count INTO v_hits;

  IF v_hits > p_limit_per_min THEN
    RAISE EXCEPTION 'RATE_LIMITED: Slow down a sec — try again in a minute.'
      USING ERRCODE = 'P0001';
  END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION public._build_room_state(
  p_room public.rooms,
  p_voter_token text,
  p_host_token text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_is_host boolean;
  v_expiry_enabled boolean;
  v_max_voters integer;
  v_max_deadline_hours integer;
  v_voter_token text;
  v_voter_hash text;
  v_voter_count integer;
  v_submitted_names jsonb;
  v_host_roster jsonb := NULL;
  v_options jsonb;
  v_ballot public.ballots;
  v_my_veto uuid;
  v_my_thumbs jsonb;
  v_my_vote jsonb;
  v_results jsonb;
  v_reveal jsonb := NULL;
BEGIN
  v_is_host := public._is_host(p_room.host_token_hash, p_host_token);
  v_expiry_enabled := public._get_setting_bool('room_expiry_enabled', false);
  v_max_voters := public._get_setting_int('max_voters_per_round', 50);
  v_max_deadline_hours := public._get_setting_int('max_deadline_hours', 168);

  v_voter_token := nullif(trim(coalesce(p_voter_token, '')), '');
  IF v_voter_token IS NOT NULL THEN
    v_voter_hash := public._hash_token(v_voter_token);
  END IF;

  SELECT
    count(*)::integer,
    coalesce(jsonb_agg(b.voter_name ORDER BY b.created_at ASC, b.id ASC), '[]'::jsonb)
  INTO v_voter_count, v_submitted_names
  FROM public.ballots b
  WHERE b.room_id = p_room.id
    AND b.round_number = p_room.round_number;

  IF v_is_host THEN
    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'voter_ref', b.id,
          'voter_name', b.voter_name,
          'submitted_at', b.created_at
        )
        ORDER BY b.created_at ASC, b.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_host_roster
    FROM public.ballots b
    WHERE b.room_id = p_room.id
      AND b.round_number = p_room.round_number;
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', o.id,
        'label', o.label,
        'position', o.position
      )
      ORDER BY o.position ASC
    ),
    '[]'::jsonb
  )
  INTO v_options
  FROM public.options o
  WHERE o.room_id = p_room.id;

  IF v_voter_hash IS NOT NULL THEN
    SELECT *
    INTO v_ballot
    FROM public.ballots b
    WHERE b.room_id = p_room.id
      AND b.round_number = p_room.round_number
      AND b.voter_token_hash = v_voter_hash;
  END IF;

  IF v_ballot.id IS NOT NULL THEN
    SELECT v.option_id
    INTO v_my_veto
    FROM public.vetoes v
    WHERE v.ballot_id = v_ballot.id;

    SELECT coalesce(
      jsonb_agg(t.option_id ORDER BY o.position ASC),
      '[]'::jsonb
    )
    INTO v_my_thumbs
    FROM public.thumbs_ups t
    JOIN public.options o ON o.id = t.option_id
    WHERE t.ballot_id = v_ballot.id;

    v_my_vote := jsonb_build_object(
      'has_submitted', true,
      'voter_name', v_ballot.voter_name,
      'vetoed_option_id', v_my_veto,
      'thumbed_option_ids', v_my_thumbs
    );
  ELSE
    v_my_vote := jsonb_build_object(
      'has_submitted', false,
      'voter_name', NULL,
      'vetoed_option_id', NULL,
      'thumbed_option_ids', '[]'::jsonb
    );
  END IF;

  IF p_room.status = 'revealed' THEN
    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'option_id', o.id,
          'label', o.label,
          'is_vetoed', (coalesce(vr.veto_count, 0) >= 1),
          'veto_count', coalesce(vr.veto_count, 0),
          'thumbs_count', coalesce(tr.thumbs_count, 0),
          'vetoed_by', coalesce(vr.vetoed_by, '[]'::jsonb),
          'thumbed_by', coalesce(tr.thumbed_by, '[]'::jsonb)
        )
        ORDER BY o.position ASC
      ),
      '[]'::jsonb
    )
    INTO v_results
    FROM public.options o
    LEFT JOIN (
      SELECT
        v.option_id,
        count(*)::integer AS veto_count,
        jsonb_agg(v.voter_name ORDER BY v.created_at ASC, v.id ASC) AS vetoed_by
      FROM public.vetoes v
      WHERE v.room_id = p_room.id
        AND v.round_number = p_room.round_number
      GROUP BY v.option_id
    ) vr ON vr.option_id = o.id
    LEFT JOIN (
      SELECT
        t.option_id,
        count(*)::integer AS thumbs_count,
        jsonb_agg(t.voter_name ORDER BY t.created_at ASC, t.id ASC) AS thumbed_by
      FROM public.thumbs_ups t
      WHERE t.room_id = p_room.id
        AND t.round_number = p_room.round_number
      GROUP BY t.option_id
    ) tr ON tr.option_id = o.id
    WHERE o.room_id = p_room.id;

    v_reveal := jsonb_build_object(
      'outcome', p_room.outcome,
      'winner_option_id', p_room.winner_option_id,
      'tied_option_ids', coalesce(to_jsonb(p_room.tied_option_ids), '[]'::jsonb),
      'tie_spin_used', p_room.tie_spin_used,
      'roast_line', p_room.roast_line,
      'results', v_results
    );
  END IF;

  RETURN jsonb_build_object(
    'code', p_room.code,
    'title', p_room.title,
    'status', p_room.status,
    'round_number', p_room.round_number,
    'created_at', p_room.created_at,
    'server_now', now(),
    'voting_deadline_at', p_room.voting_deadline_at,
    'expires_at', p_room.expires_at,
    'expiry_enabled', v_expiry_enabled,
    'limits', jsonb_build_object(
      'min_options', 3,
      'max_options', 8,
      'max_option_length', 80,
      'max_title_length', 80,
      'max_name_length', 32,
      'max_voters_per_round', v_max_voters,
      'max_deadline_hours', v_max_deadline_hours
    ),
    'is_host', v_is_host,
    'voter_count', v_voter_count,
    'submitted_names', v_submitted_names,
    'host_roster', v_host_roster,
    'options', v_options,
    'my_vote', v_my_vote,
    'reveal', v_reveal
  );
END;
$fn$;

REVOKE ALL ON FUNCTION public._get_setting_bool(text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._get_setting_int(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._is_room_expired(public.rooms) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._check_rate_limit(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._build_room_state(public.rooms, text, text) FROM PUBLIC, anon, authenticated;
