-- Veto backend schema and strict RLS policies
-- Contract: docs/contract.md (MAU-7 / MAU-10)

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE TABLE public.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_-]{4,24}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  status text NOT NULL DEFAULT 'voting' CHECK (status IN ('voting', 'revealed')),
  round_number integer NOT NULL DEFAULT 1 CHECK (round_number >= 1),
  host_token_hash text NOT NULL CHECK (char_length(host_token_hash) = 64),
  outcome text NULL CHECK (outcome IN ('winner', 'tie', 'all_vetoed')),
  winner_option_id uuid NULL,
  tied_option_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  tie_spin_used boolean NOT NULL DEFAULT false,
  roast_line text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revealed_at timestamptz NULL
);

CREATE TABLE public.options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  position integer NOT NULL CHECK (position >= 0),
  UNIQUE (room_id, position)
);

ALTER TABLE public.rooms
  ADD CONSTRAINT rooms_winner_option_id_fkey
  FOREIGN KEY (winner_option_id)
  REFERENCES public.options(id)
  ON DELETE SET NULL;

CREATE TABLE public.ballots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  round_number integer NOT NULL CHECK (round_number >= 1),
  voter_token_hash text NOT NULL CHECK (char_length(voter_token_hash) = 64),
  voter_name text NOT NULL CHECK (char_length(voter_name) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, round_number, voter_token_hash)
);

CREATE TABLE public.vetoes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  round_number integer NOT NULL CHECK (round_number >= 1),
  ballot_id uuid NOT NULL REFERENCES public.ballots(id) ON DELETE CASCADE,
  option_id uuid NOT NULL REFERENCES public.options(id) ON DELETE CASCADE,
  voter_token_hash text NOT NULL CHECK (char_length(voter_token_hash) = 64),
  voter_name text NOT NULL CHECK (char_length(voter_name) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ballot_id),
  UNIQUE (room_id, round_number, voter_token_hash)
);

CREATE TABLE public.thumbs_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  round_number integer NOT NULL CHECK (round_number >= 1),
  ballot_id uuid NOT NULL REFERENCES public.ballots(id) ON DELETE CASCADE,
  option_id uuid NOT NULL REFERENCES public.options(id) ON DELETE CASCADE,
  voter_token_hash text NOT NULL CHECK (char_length(voter_token_hash) = 64),
  voter_name text NOT NULL CHECK (char_length(voter_name) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ballot_id, option_id),
  UNIQUE (room_id, round_number, voter_token_hash, option_id)
);

CREATE INDEX idx_options_room_position ON public.options (room_id, position);
CREATE INDEX idx_ballots_room_round ON public.ballots (room_id, round_number, created_at, id);
CREATE INDEX idx_vetoes_room_round_option ON public.vetoes (room_id, round_number, option_id);
CREATE INDEX idx_thumbs_room_round_option ON public.thumbs_ups (room_id, round_number, option_id);

-- Strict Row-Level Security: deny direct table access for anon & authenticated
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.options ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ballots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vetoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.thumbs_ups ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.rooms FORCE ROW LEVEL SECURITY;
ALTER TABLE public.options FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ballots FORCE ROW LEVEL SECURITY;
ALTER TABLE public.vetoes FORCE ROW LEVEL SECURITY;
ALTER TABLE public.thumbs_ups FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.rooms FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.options FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ballots FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.vetoes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.thumbs_ups FROM PUBLIC, anon, authenticated;

CREATE POLICY deny_direct_rooms ON public.rooms
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_direct_options ON public.options
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_direct_ballots ON public.ballots
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_direct_vetoes ON public.vetoes
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_direct_thumbs_ups ON public.thumbs_ups
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
