import { createClient } from '@supabase/supabase-js';
import { makeAppError, parseApiError } from './logic.js';

export function isSupabaseConfigured(env = import.meta.env) {
  return Boolean(env?.VITE_SUPABASE_URL && env?.VITE_SUPABASE_ANON_KEY);
}

export function createSupabaseApi(client) {
  async function callRpc(name, params) {
    if (!client) {
      throw makeAppError('CONFIG_MISSING');
    }
    try {
      const { data, error } = await client.rpc(name, params);
      if (error) {
        const parsed = parseApiError(error);
        throw makeAppError(parsed.code, error.message);
      }
      return data;
    } catch (err) {
      if (err?.code && typeof err.code === 'string' && err.code === err.code.toUpperCase()) {
        throw err;
      }
      const parsed = parseApiError(err);
      throw makeAppError(parsed.code, err?.message);
    }
  }

  return {
    isDemo: false,
    createRoom({ title, options, deadlineAt = null }) {
      const params = {
        p_title: title,
        p_options: options,
      };
      // Pass optional deadline only when set so callers stay backward-compatible with v1 RPC.
      if (deadlineAt) {
        params.p_deadline_at = deadlineAt;
      }
      return callRpc('create_room', params);
    },
    getRoomState({ code, voterToken, hostToken }) {
      return callRpc('get_room_state', {
        p_code: code,
        p_voter_token: voterToken ?? null,
        p_host_token: hostToken ?? null,
      });
    },
    submitVote({ code, voterToken, voterName, vetoedOptionId, thumbedOptionIds }) {
      return callRpc('submit_vote', {
        p_code: code,
        p_voter_token: voterToken,
        p_voter_name: voterName,
        p_vetoed_option_id: vetoedOptionId ?? null,
        p_thumbed_option_ids: thumbedOptionIds ?? [],
      });
    },
    revealRoom({ code, hostToken }) {
      return callRpc('reveal_room', {
        p_code: code,
        p_host_token: hostToken,
      });
    },
    spinTiebreak({ code, hostToken }) {
      return callRpc('spin_tiebreak', {
        p_code: code,
        p_host_token: hostToken,
      });
    },
    resetRoom({ code, hostToken }) {
      return callRpc('reset_room', {
        p_code: code,
        p_host_token: hostToken,
      });
    },
    setRoomDeadline({ code, hostToken, deadlineAt }) {
      return callRpc('set_room_deadline', {
        p_code: code,
        p_host_token: hostToken,
        p_deadline_at: deadlineAt ?? null,
      });
    },
    removeVoter({ code, hostToken, voterRef }) {
      return callRpc('remove_voter', {
        p_code: code,
        p_host_token: hostToken,
        p_voter_ref: voterRef,
      });
    },
  };
}

export function createDefaultApi(env = import.meta.env) {
  if (!isSupabaseConfigured(env)) {
    return createSupabaseApi(null);
  }
  const client = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  return createSupabaseApi(client);
}
