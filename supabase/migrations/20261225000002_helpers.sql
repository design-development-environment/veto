-- Internal helper functions (never directly executable by clients)

CREATE OR REPLACE FUNCTION public._hash_token(p_token text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = public, pg_temp
AS $fn$
  SELECT encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');
$fn$;

CREATE OR REPLACE FUNCTION public._const_time_eq(p_a text, p_b text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_len integer;
  v_diff integer := 0;
  i integer;
BEGIN
  IF p_a IS NULL OR p_b IS NULL THEN
    RETURN false;
  END IF;
  v_len := char_length(p_a);
  IF v_len <> char_length(p_b) THEN
    RETURN false;
  END IF;
  FOR i IN 1..v_len LOOP
    v_diff := v_diff | (ascii(substr(p_a, i, 1)) # ascii(substr(p_b, i, 1)));
  END LOOP;
  RETURN v_diff = 0;
END;
$fn$;

CREATE OR REPLACE FUNCTION public._is_host(p_room_hash text, p_host_token text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_trimmed text;
BEGIN
  v_trimmed := nullif(trim(coalesce(p_host_token, '')), '');
  IF v_trimmed IS NULL THEN
    RETURN false;
  END IF;
  RETURN public._const_time_eq(p_room_hash, public._hash_token(v_trimmed));
END;
$fn$;

CREATE OR REPLACE FUNCTION public._generate_room_code()
RETURNS text
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_alphabet constant text := 'abcdefghjkmnpqrstuvwxyz23456789';
  v_bytes bytea := extensions.gen_random_bytes(6);
  v_code text := '';
  i integer;
BEGIN
  FOR i IN 0..5 LOOP
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 29) + 1, 1);
  END LOOP;
  RETURN v_code;
END;
$fn$;

CREATE OR REPLACE FUNCTION public._pick_roast(p_seed text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_roasts constant text[] := ARRAY[
    'You people are impossible. Try again.',
    'Congrats, everyone is staying home and staring at the wall.',
    'Peak "anything is fine" energy — zero survivors, maximum drama.',
    'Order toast and reconsider your friendships.',
    'Every single option got axed. Honestly, impressive teamwork.'
  ];
  v_idx integer;
BEGIN
  v_idx := (abs(hashtext(coalesce(p_seed, ''))) % array_length(v_roasts, 1)) + 1;
  RETURN v_roasts[v_idx];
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
  v_voter_token text;
  v_voter_hash text;
  v_voter_count integer;
  v_submitted_names jsonb;
  v_options jsonb;
  v_ballot public.ballots;
  v_my_veto uuid;
  v_my_thumbs jsonb;
  v_my_vote jsonb;
  v_results jsonb;
  v_reveal jsonb := NULL;
BEGIN
  v_is_host := public._is_host(p_room.host_token_hash, p_host_token);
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
    'is_host', v_is_host,
    'voter_count', v_voter_count,
    'submitted_names', v_submitted_names,
    'options', v_options,
    'my_vote', v_my_vote,
    'reveal', v_reveal
  );
END;
$fn$;

REVOKE ALL ON FUNCTION public._hash_token(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._const_time_eq(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._is_host(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._generate_room_code() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._pick_roast(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._build_room_state(public.rooms, text, text) FROM PUBLIC, anon, authenticated;
