-- M3 public SECURITY DEFINER RPCs (create_room overload fix, deadlines, roster removal, expiry guard, rate guard)

DROP FUNCTION IF EXISTS public.create_room(text, text[]);

CREATE OR REPLACE FUNCTION public.create_room(
  p_title text DEFAULT NULL,
  p_options text[] DEFAULT '{}'::text[],
  p_deadline_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_title text;
  v_raw text;
  v_item text;
  v_cleaned text[] := ARRAY[]::text[];
  v_seen text[] := ARRAY[]::text[];
  v_max_deadline_hours integer;
  v_expiry_enabled boolean;
  v_ttl_hours integer;
  v_expires_at timestamptz := NULL;
  v_code text;
  v_host_token text;
  v_host_hash text;
  v_room public.rooms;
  v_options_json jsonb;
  v_attempt integer := 0;
  v_pos integer := 0;
BEGIN
  PERFORM public._check_rate_limit(
    'create_room',
    public._get_setting_int('create_room_rate_limit_per_min', 30)
  );

  v_title := left(trim(regexp_replace(coalesce(p_title, ''), '\s+', ' ', 'g')), 80);
  IF v_title = '' THEN
    v_title := 'What are we doing?';
  END IF;

  IF p_options IS NULL THEN
    RAISE EXCEPTION 'INVALID_OPTIONS: Add 3 to 8 different options to start.'
      USING ERRCODE = 'P0001';
  END IF;

  FOREACH v_raw IN ARRAY p_options LOOP
    v_item := trim(regexp_replace(coalesce(v_raw, ''), '\s+', ' ', 'g'));
    IF v_item <> '' THEN
      IF char_length(v_item) > 80 THEN
        RAISE EXCEPTION 'INVALID_OPTIONS: Each option must be 80 characters or fewer.'
          USING ERRCODE = 'P0001';
      END IF;
      IF lower(v_item) = ANY(v_seen) THEN
        RAISE EXCEPTION 'INVALID_OPTIONS: Add 3 to 8 different options to start.'
          USING ERRCODE = 'P0001';
      END IF;
      v_cleaned := array_append(v_cleaned, v_item);
      v_seen := array_append(v_seen, lower(v_item));
    END IF;
  END LOOP;

  IF coalesce(array_length(v_cleaned, 1), 0) < 3 OR array_length(v_cleaned, 1) > 8 THEN
    RAISE EXCEPTION 'INVALID_OPTIONS: Add 3 to 8 different options to start.'
      USING ERRCODE = 'P0001';
  END IF;

  v_max_deadline_hours := public._get_setting_int('max_deadline_hours', 168);
  IF p_deadline_at IS NOT NULL THEN
    IF p_deadline_at <= now() OR p_deadline_at > now() + make_interval(hours => v_max_deadline_hours) THEN
      RAISE EXCEPTION 'INVALID_DEADLINE: Pick a future deadline within the next 7 days.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_expiry_enabled := public._get_setting_bool('room_expiry_enabled', false);
  IF v_expiry_enabled THEN
    v_ttl_hours := public._get_setting_int('room_expiry_ttl_hours', 168);
    v_expires_at := now() + make_interval(hours => v_ttl_hours);
  END IF;

  v_host_token := 'host_' || encode(extensions.gen_random_bytes(24), 'hex');
  v_host_hash := public._hash_token(v_host_token);

  LOOP
    v_attempt := v_attempt + 1;
    v_code := public._generate_room_code();
    BEGIN
      INSERT INTO public.rooms (code, title, host_token_hash, voting_deadline_at, expires_at)
      VALUES (v_code, v_title, v_host_hash, p_deadline_at, v_expires_at)
      RETURNING * INTO v_room;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF v_attempt >= 10 THEN
        RAISE;
      END IF;
    END;
  END LOOP;

  FOR v_pos IN 1..array_length(v_cleaned, 1) LOOP
    INSERT INTO public.options (room_id, label, position)
    VALUES (v_room.id, v_cleaned[v_pos], v_pos - 1);
  END LOOP;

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
  INTO v_options_json
  FROM public.options o
  WHERE o.room_id = v_room.id;

  RETURN jsonb_build_object(
    'code', v_room.code,
    'title', v_room.title,
    'status', v_room.status,
    'round_number', v_room.round_number,
    'host_token', v_host_token,
    'voting_deadline_at', v_room.voting_deadline_at,
    'expires_at', v_room.expires_at,
    'expiry_enabled', v_expiry_enabled,
    'options', v_options_json
  );
END;
$fn$;

CREATE OR REPLACE FUNCTION public.get_room_state(
  p_code text,
  p_voter_token text DEFAULT NULL,
  p_host_token text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')));

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._build_room_state(v_room, p_voter_token, p_host_token);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.submit_vote(
  p_code text,
  p_voter_token text,
  p_voter_name text,
  p_vetoed_option_id uuid DEFAULT NULL,
  p_thumbed_option_ids uuid[] DEFAULT '{}'::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
  v_voter_token text;
  v_voter_hash text;
  v_voter_name text;
  v_max_voters integer;
  v_current_voters integer;
  v_thumbs uuid[];
  v_valid_thumb_count integer;
  v_ballot_id uuid;
  v_thumb_id uuid;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')))
  FOR UPDATE;

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.status <> 'voting' THEN
    RAISE EXCEPTION 'VOTING_CLOSED: Too slow! Picks are already revealed.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.voting_deadline_at IS NOT NULL AND now() >= v_room.voting_deadline_at THEN
    RAISE EXCEPTION 'DEADLINE_PASSED: Voting closed when the deadline passed. Waiting for the host to reveal!'
      USING ERRCODE = 'P0001';
  END IF;

  v_voter_token := trim(coalesce(p_voter_token, ''));
  IF char_length(v_voter_token) < 16 OR char_length(v_voter_token) > 128 THEN
    RAISE EXCEPTION 'INVALID_VOTE: Missing or invalid voter token.'
      USING ERRCODE = 'P0001';
  END IF;

  v_voter_name := trim(regexp_replace(coalesce(p_voter_name, ''), '\s+', ' ', 'g'));
  IF char_length(v_voter_name) = 0 OR char_length(v_voter_name) > 32 THEN
    RAISE EXCEPTION 'INVALID_NAME: Drop your name so the group knows who voted.'
      USING ERRCODE = 'P0001';
  END IF;

  v_voter_hash := public._hash_token(v_voter_token);

  IF EXISTS (
    SELECT 1
    FROM public.ballots b
    WHERE b.room_id = v_room.id
      AND b.round_number = v_room.round_number
      AND b.voter_token_hash = v_voter_hash
  ) THEN
    RAISE EXCEPTION 'ALREADY_VOTED: Your veto is already locked in for this round.'
      USING ERRCODE = 'P0001';
  END IF;

  v_max_voters := public._get_setting_int('max_voters_per_round', 50);
  SELECT count(*)::integer
  INTO v_current_voters
  FROM public.ballots b
  WHERE b.room_id = v_room.id
    AND b.round_number = v_room.round_number;

  IF v_current_voters >= v_max_voters THEN
    RAISE EXCEPTION 'MAX_VOTERS_REACHED: This room is full (%/% votes).', v_max_voters, v_max_voters
      USING ERRCODE = 'P0001';
  END IF;

  IF p_vetoed_option_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.options o
      WHERE o.id = p_vetoed_option_id
        AND o.room_id = v_room.id
    ) THEN
      RAISE EXCEPTION 'INVALID_VOTE: Check your picks — one veto max, and you can''t thumbs-up what you vetoed.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT coalesce(array_agg(DISTINCT x), '{}'::uuid[])
  INTO v_thumbs
  FROM unnest(coalesce(p_thumbed_option_ids, '{}'::uuid[])) AS x
  WHERE x IS NOT NULL;

  IF p_vetoed_option_id IS NOT NULL AND p_vetoed_option_id = ANY(v_thumbs) THEN
    RAISE EXCEPTION 'INVALID_VOTE: Check your picks — one veto max, and you can''t thumbs-up what you vetoed.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::integer
  INTO v_valid_thumb_count
  FROM public.options o
  WHERE o.room_id = v_room.id
    AND o.id = ANY(v_thumbs);

  IF v_valid_thumb_count <> coalesce(array_length(v_thumbs, 1), 0) THEN
    RAISE EXCEPTION 'INVALID_VOTE: Check your picks — one veto max, and you can''t thumbs-up what you vetoed.'
      USING ERRCODE = 'P0001';
  END IF;

  BEGIN
    INSERT INTO public.ballots (room_id, round_number, voter_token_hash, voter_name)
    VALUES (v_room.id, v_room.round_number, v_voter_hash, v_voter_name)
    RETURNING id INTO v_ballot_id;

    IF p_vetoed_option_id IS NOT NULL THEN
      INSERT INTO public.vetoes (
        room_id,
        round_number,
        ballot_id,
        option_id,
        voter_token_hash,
        voter_name
      )
      VALUES (
        v_room.id,
        v_room.round_number,
        v_ballot_id,
        p_vetoed_option_id,
        v_voter_hash,
        v_voter_name
      );
    END IF;

    FOREACH v_thumb_id IN ARRAY v_thumbs LOOP
      INSERT INTO public.thumbs_ups (
        room_id,
        round_number,
        ballot_id,
        option_id,
        voter_token_hash,
        voter_name
      )
      VALUES (
        v_room.id,
        v_room.round_number,
        v_ballot_id,
        v_thumb_id,
        v_voter_hash,
        v_voter_name
      );
    END LOOP;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'ALREADY_VOTED: Your veto is already locked in for this round.'
      USING ERRCODE = 'P0001';
  END;

  RETURN public._build_room_state(v_room, v_voter_token, NULL);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.reveal_room(
  p_code text,
  p_host_token text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
  v_voter_count integer;
  v_survivor_ids uuid[];
  v_max_thumbs integer;
  v_leader_ids uuid[];
  v_outcome text;
  v_winner_id uuid := NULL;
  v_tied_ids uuid[] := '{}'::uuid[];
  v_roast text := NULL;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')))
  FOR UPDATE;

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT public._is_host(v_room.host_token_hash, p_host_token) THEN
    RAISE EXCEPTION 'NOT_HOST: Only the host can do that.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.status = 'revealed' THEN
    RETURN public._build_room_state(v_room, NULL, p_host_token);
  END IF;

  SELECT count(*)::integer
  INTO v_voter_count
  FROM public.ballots b
  WHERE b.room_id = v_room.id
    AND b.round_number = v_room.round_number;

  IF v_voter_count = 0 THEN
    RAISE EXCEPTION 'NO_VOTES_YET: Wait for at least one vote before revealing!'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT coalesce(array_agg(o.id ORDER BY o.position ASC), '{}'::uuid[])
  INTO v_survivor_ids
  FROM public.options o
  WHERE o.room_id = v_room.id
    AND NOT EXISTS (
      SELECT 1
      FROM public.vetoes v
      WHERE v.room_id = v_room.id
        AND v.round_number = v_room.round_number
        AND v.option_id = o.id
    );

  IF coalesce(array_length(v_survivor_ids, 1), 0) = 0 THEN
    v_outcome := 'all_vetoed';
    v_roast := public._pick_roast(v_room.code || ':' || v_room.round_number::text);
  ELSIF array_length(v_survivor_ids, 1) = 1 THEN
    v_outcome := 'winner';
    v_winner_id := v_survivor_ids[1];
  ELSE
    WITH survivor_counts AS (
      SELECT
        o.id,
        o.position,
        (
          SELECT count(*)::integer
          FROM public.thumbs_ups t
          WHERE t.room_id = v_room.id
            AND t.round_number = v_room.round_number
            AND t.option_id = o.id
        ) AS thumbs_count
      FROM public.options o
      WHERE o.id = ANY(v_survivor_ids)
    )
    SELECT max(thumbs_count)
    INTO v_max_thumbs
    FROM survivor_counts;

    WITH survivor_counts AS (
      SELECT
        o.id,
        o.position,
        (
          SELECT count(*)::integer
          FROM public.thumbs_ups t
          WHERE t.room_id = v_room.id
            AND t.round_number = v_room.round_number
            AND t.option_id = o.id
        ) AS thumbs_count
      FROM public.options o
      WHERE o.id = ANY(v_survivor_ids)
    )
    SELECT coalesce(array_agg(id ORDER BY position ASC), '{}'::uuid[])
    INTO v_leader_ids
    FROM survivor_counts
    WHERE thumbs_count = v_max_thumbs;

    IF array_length(v_leader_ids, 1) = 1 THEN
      v_outcome := 'winner';
      v_winner_id := v_leader_ids[1];
    ELSE
      v_outcome := 'tie';
      v_tied_ids := v_leader_ids;
    END IF;
  END IF;

  UPDATE public.rooms
  SET
    status = 'revealed',
    outcome = v_outcome,
    winner_option_id = v_winner_id,
    tied_option_ids = v_tied_ids,
    tie_spin_used = false,
    roast_line = v_roast,
    revealed_at = now()
  WHERE id = v_room.id
  RETURNING * INTO v_room;

  RETURN public._build_room_state(v_room, NULL, p_host_token);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.spin_tiebreak(
  p_code text,
  p_host_token text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
  v_tie_count integer;
  v_rand_idx integer;
  v_winner_id uuid;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')))
  FOR UPDATE;

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT public._is_host(v_room.host_token_hash, p_host_token) THEN
    RAISE EXCEPTION 'NOT_HOST: Only the host can do that.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.status <> 'revealed' THEN
    RAISE EXCEPTION 'NOT_REVEALED: Reveal the picks first!'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.tie_spin_used THEN
    RETURN public._build_room_state(v_room, NULL, p_host_token);
  END IF;

  v_tie_count := coalesce(array_length(v_room.tied_option_ids, 1), 0);
  IF v_room.outcome <> 'tie' OR v_tie_count < 2 THEN
    RAISE EXCEPTION 'NOT_TIE: No tie to break!'
      USING ERRCODE = 'P0001';
  END IF;

  v_rand_idx := (get_byte(extensions.gen_random_bytes(1), 0) % v_tie_count) + 1;
  v_winner_id := v_room.tied_option_ids[v_rand_idx];

  UPDATE public.rooms
  SET
    outcome = 'winner',
    winner_option_id = v_winner_id,
    tie_spin_used = true
  WHERE id = v_room.id
  RETURNING * INTO v_room;

  RETURN public._build_room_state(v_room, NULL, p_host_token);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.reset_room(
  p_code text,
  p_host_token text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')))
  FOR UPDATE;

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT public._is_host(v_room.host_token_hash, p_host_token) THEN
    RAISE EXCEPTION 'NOT_HOST: Only the host can do that.'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.rooms
  SET
    round_number = v_room.round_number + 1,
    status = 'voting',
    outcome = NULL,
    winner_option_id = NULL,
    tied_option_ids = '{}'::uuid[],
    tie_spin_used = false,
    roast_line = NULL,
    revealed_at = NULL,
    voting_deadline_at = NULL
  WHERE id = v_room.id
  RETURNING * INTO v_room;

  RETURN public._build_room_state(v_room, NULL, p_host_token);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.set_room_deadline(
  p_code text,
  p_host_token text,
  p_deadline_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
  v_max_deadline_hours integer;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')))
  FOR UPDATE;

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT public._is_host(v_room.host_token_hash, p_host_token) THEN
    RAISE EXCEPTION 'NOT_HOST: Only the host can do that.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.status <> 'voting' THEN
    RAISE EXCEPTION 'VOTING_CLOSED: Too slow! Picks are already revealed.'
      USING ERRCODE = 'P0001';
  END IF;

  v_max_deadline_hours := public._get_setting_int('max_deadline_hours', 168);
  IF p_deadline_at IS NOT NULL THEN
    IF p_deadline_at <= now() OR p_deadline_at > now() + make_interval(hours => v_max_deadline_hours) THEN
      RAISE EXCEPTION 'INVALID_DEADLINE: Pick a future deadline within the next 7 days.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  UPDATE public.rooms
  SET voting_deadline_at = p_deadline_at
  WHERE id = v_room.id
  RETURNING * INTO v_room;

  RETURN public._build_room_state(v_room, NULL, p_host_token);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.remove_voter(
  p_code text,
  p_host_token text,
  p_voter_ref uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_room public.rooms;
  v_deleted_id uuid;
BEGIN
  SELECT *
  INTO v_room
  FROM public.rooms r
  WHERE r.code = lower(trim(coalesce(p_code, '')))
  FOR UPDATE;

  IF v_room.id IS NULL THEN
    RAISE EXCEPTION 'ROOM_NOT_FOUND: Couldn''t find that Veto link. Double-check it?'
      USING ERRCODE = 'P0001';
  END IF;

  IF public._is_room_expired(v_room) THEN
    RAISE EXCEPTION 'ROOM_EXPIRED: This room has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT public._is_host(v_room.host_token_hash, p_host_token) THEN
    RAISE EXCEPTION 'NOT_HOST: Only the host can do that.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_room.status <> 'voting' THEN
    RAISE EXCEPTION 'VOTING_CLOSED: Too slow! Picks are already revealed.'
      USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.ballots
  WHERE id = p_voter_ref
    AND room_id = v_room.id
    AND round_number = v_room.round_number
  RETURNING id INTO v_deleted_id;

  IF v_deleted_id IS NULL THEN
    RAISE EXCEPTION 'VOTER_NOT_FOUND: That ballot isn''t in this round anymore.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._build_room_state(v_room, NULL, p_host_token);
END;
$fn$;

REVOKE ALL ON FUNCTION public.create_room(text, text[], timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_room_state(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_vote(text, text, text, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reveal_room(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.spin_tiebreak(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reset_room(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_room_deadline(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.remove_voter(text, text, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.create_room(text, text[], timestamptz) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_room_state(text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_vote(text, text, text, uuid, uuid[]) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reveal_room(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.spin_tiebreak(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_room(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_room_deadline(text, text, timestamptz) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remove_voter(text, text, uuid) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
