import {
  DEFAULT_LIMITS,
  DEFAULT_TITLE,
  makeAppError,
  pickRoast,
  validateDeadline,
  validateOptions,
  validateVoterName,
} from './logic.js';
import { generateToken } from './tokens.js';

function randomCode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 6; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

/**
 * In-memory mirror of docs/contract.md (v2) used for unit tests and `?demo=1` local previews.
 * Enforces pre-reveal secrecy, single-veto-per-round, host-token checks, limits,
 * deadline/remove/rerun controls, and room expiry switched OFF by default.
 */
export function createMockApi(initialOptions = {}) {
  const rooms = new Map();
  const nowFn = typeof initialOptions.now === 'function' ? initialOptions.now : () => Date.now();
  const settings = {
    room_expiry_enabled: Boolean(initialOptions.roomExpiryEnabled ?? false),
    room_expiry_ttl_hours: Number(initialOptions.roomExpiryTtlHours ?? 168),
    max_voters_per_round: Number(initialOptions.maxVotersPerRound ?? DEFAULT_LIMITS.max_voters_per_round),
    max_deadline_hours: Number(initialOptions.maxDeadlineHours ?? DEFAULT_LIMITS.max_deadline_hours),
  };

  function isRoomExpired(room) {
    if (!settings.room_expiry_enabled) return false;
    if (!room.expires_at) return false;
    return nowFn() >= Date.parse(room.expires_at);
  }

  function buildLimits() {
    return {
      ...DEFAULT_LIMITS,
      max_voters_per_round: settings.max_voters_per_round,
      max_deadline_hours: settings.max_deadline_hours,
    };
  }

  function buildReveal(room) {
    const roundVotes = room.votes.filter((v) => v.round_number === room.round_number);
    const results = room.options.map((opt) => {
      const vetoedBy = roundVotes
        .filter((v) => v.vetoed_option_id === opt.id)
        .map((v) => v.voter_name);
      const thumbedBy = roundVotes
        .filter((v) => v.thumbed_option_ids.includes(opt.id))
        .map((v) => v.voter_name);
      return {
        option_id: opt.id,
        label: opt.label,
        is_vetoed: vetoedBy.length > 0,
        veto_count: vetoedBy.length,
        thumbs_count: thumbedBy.length,
        vetoed_by: vetoedBy,
        thumbed_by: thumbedBy,
      };
    });

    return {
      outcome: room.outcome,
      winner_option_id: room.winner_option_id,
      tied_option_ids: [...room.tied_option_ids],
      tie_spin_used: room.tie_spin_used,
      roast_line: room.roast_line,
      results,
    };
  }

  function serializeState(room, voterToken, hostToken) {
    const roundVotes = room.votes.filter((v) => v.round_number === room.round_number);
    const mine = voterToken ? roundVotes.find((v) => v.voter_token === voterToken) : null;
    const isHost = Boolean(hostToken && hostToken === room.host_token);

    return {
      code: room.code,
      title: room.title,
      status: room.status,
      round_number: room.round_number,
      created_at: room.created_at,
      server_now: new Date(nowFn()).toISOString(),
      voting_deadline_at: room.voting_deadline_at,
      expires_at: room.expires_at,
      expiry_enabled: settings.room_expiry_enabled,
      limits: buildLimits(),
      is_host: isHost,
      voter_count: roundVotes.length,
      submitted_names: roundVotes.map((v) => v.voter_name),
      // Strictly host-only; zero picks and zero token hashes.
      host_roster: isHost
        ? roundVotes.map((v) => ({
            voter_ref: v.id,
            voter_name: v.voter_name,
            submitted_at: v.submitted_at,
          }))
        : null,
      options: room.options.map((o) => ({ ...o })),
      my_vote: mine
        ? {
            has_submitted: true,
            voter_name: mine.voter_name,
            vetoed_option_id: mine.vetoed_option_id,
            thumbed_option_ids: [...mine.thumbed_option_ids],
          }
        : {
            has_submitted: false,
            voter_name: null,
            vetoed_option_id: null,
            thumbed_option_ids: [],
          },
      reveal: room.status === 'revealed' ? buildReveal(room) : null,
    };
  }

  function requireRoom(code) {
    const room = rooms.get(String(code ?? '').toLowerCase());
    if (!room) throw makeAppError('ROOM_NOT_FOUND');
    if (isRoomExpired(room)) throw makeAppError('ROOM_EXPIRED');
    return room;
  }

  function requireHost(room, hostToken) {
    if (!hostToken || hostToken !== room.host_token) {
      throw makeAppError('NOT_HOST');
    }
  }

  return {
    isDemo: true,
    async createRoom({ title, options, deadlineAt = null }) {
      const check = validateOptions(options, buildLimits());
      if (!check.ok) throw makeAppError('INVALID_OPTIONS', check.message);

      const deadlineCheck = validateDeadline(deadlineAt, nowFn(), settings.max_deadline_hours);
      if (!deadlineCheck.ok) throw makeAppError('INVALID_DEADLINE', deadlineCheck.message);

      let code = randomCode();
      while (rooms.has(code)) code = randomCode();

      const createdAtMs = nowFn();
      const expiresAt = settings.room_expiry_enabled
        ? new Date(createdAtMs + settings.room_expiry_ttl_hours * 60 * 60 * 1000).toISOString()
        : null;

      const room = {
        code,
        title: String(title ?? '').trim().slice(0, 80) || DEFAULT_TITLE,
        status: 'voting',
        round_number: 1,
        created_at: new Date(createdAtMs).toISOString(),
        voting_deadline_at: deadlineCheck.iso,
        expires_at: expiresAt,
        host_token: `host_${generateToken().replaceAll('-', '')}`,
        options: check.options.map((label, position) => ({
          id: generateToken(),
          label,
          position,
        })),
        votes: [],
        outcome: null,
        winner_option_id: null,
        tied_option_ids: [],
        tie_spin_used: false,
        roast_line: null,
      };
      rooms.set(code, room);

      return {
        code: room.code,
        title: room.title,
        status: room.status,
        round_number: room.round_number,
        voting_deadline_at: room.voting_deadline_at,
        expires_at: room.expires_at,
        expiry_enabled: settings.room_expiry_enabled,
        host_token: room.host_token,
        options: room.options.map((o) => ({ ...o })),
      };
    },

    async getRoomState({ code, voterToken, hostToken }) {
      const room = requireRoom(code);
      return serializeState(room, voterToken, hostToken);
    },

    async submitVote({ code, voterToken, voterName, vetoedOptionId, thumbedOptionIds = [] }) {
      const room = requireRoom(code);
      if (room.status !== 'voting') throw makeAppError('VOTING_CLOSED');
      if (room.voting_deadline_at && nowFn() >= Date.parse(room.voting_deadline_at)) {
        throw makeAppError('DEADLINE_PASSED');
      }
      if (!voterToken || String(voterToken).length < 16) {
        throw makeAppError('INVALID_VOTE', 'Missing voter token.');
      }

      const roundVotes = room.votes.filter((v) => v.round_number === room.round_number);
      const already = roundVotes.find((v) => v.voter_token === voterToken);
      if (already) throw makeAppError('ALREADY_VOTED');

      if (roundVotes.length >= settings.max_voters_per_round) {
        throw makeAppError('MAX_VOTERS_REACHED');
      }

      const nameCheck = validateVoterName(voterName);
      if (!nameCheck.ok) throw makeAppError('INVALID_NAME');

      const validIds = new Set(room.options.map((o) => o.id));
      const vetoId = vetoedOptionId || null;
      if (vetoId && !validIds.has(vetoId)) {
        throw makeAppError('INVALID_VOTE', 'Vetoed option does not exist.');
      }

      const thumbs = Array.from(new Set(thumbedOptionIds.filter(Boolean)));
      for (const id of thumbs) {
        if (!validIds.has(id) || id === vetoId) {
          throw makeAppError('INVALID_VOTE');
        }
      }

      room.votes.push({
        id: generateToken(),
        round_number: room.round_number,
        voter_token: voterToken,
        voter_name: nameCheck.name,
        vetoed_option_id: vetoId,
        thumbed_option_ids: thumbs,
        submitted_at: new Date(nowFn()).toISOString(),
      });

      return serializeState(room, voterToken, null);
    },

    async revealRoom({ code, hostToken }) {
      const room = requireRoom(code);
      requireHost(room, hostToken);
      if (room.status === 'revealed') {
        return serializeState(room, null, hostToken);
      }

      const roundVotes = room.votes.filter((v) => v.round_number === room.round_number);
      if (roundVotes.length === 0) throw makeAppError('NO_VOTES_YET');

      const tallies = room.options.map((opt) => ({
        id: opt.id,
        vetoed: roundVotes.some((v) => v.vetoed_option_id === opt.id),
        thumbs: roundVotes.filter((v) => v.thumbed_option_ids.includes(opt.id)).length,
      }));
      const survivors = tallies.filter((t) => !t.vetoed);

      room.status = 'revealed';
      room.tie_spin_used = false;

      if (survivors.length === 0) {
        room.outcome = 'all_vetoed';
        room.winner_option_id = null;
        room.tied_option_ids = [];
        room.roast_line = pickRoast(`${room.code}:${room.round_number}`);
      } else if (survivors.length === 1) {
        room.outcome = 'winner';
        room.winner_option_id = survivors[0].id;
        room.tied_option_ids = [];
        room.roast_line = null;
      } else {
        const maxThumbs = Math.max(...survivors.map((s) => s.thumbs));
        const leaders = survivors.filter((s) => s.thumbs === maxThumbs);
        if (leaders.length === 1) {
          room.outcome = 'winner';
          room.winner_option_id = leaders[0].id;
          room.tied_option_ids = [];
        } else {
          room.outcome = 'tie';
          room.winner_option_id = null;
          room.tied_option_ids = leaders.map((l) => l.id);
        }
        room.roast_line = null;
      }

      return serializeState(room, null, hostToken);
    },

    async spinTiebreak({ code, hostToken }) {
      const room = requireRoom(code);
      requireHost(room, hostToken);
      if (room.status !== 'revealed') throw makeAppError('NOT_REVEALED');
      if (room.tie_spin_used) return serializeState(room, null, hostToken);
      if (room.outcome !== 'tie' || room.tied_option_ids.length < 2) {
        throw makeAppError('NOT_TIE');
      }

      const pickIdx = Math.floor(Math.random() * room.tied_option_ids.length);
      room.winner_option_id = room.tied_option_ids[pickIdx];
      room.outcome = 'winner';
      room.tie_spin_used = true;

      return serializeState(room, null, hostToken);
    },

    async resetRoom({ code, hostToken }) {
      const room = requireRoom(code);
      requireHost(room, hostToken);

      room.round_number += 1;
      room.status = 'voting';
      room.voting_deadline_at = null;
      room.outcome = null;
      room.winner_option_id = null;
      room.tied_option_ids = [];
      room.tie_spin_used = false;
      room.roast_line = null;

      return serializeState(room, null, hostToken);
    },

    async setRoomDeadline({ code, hostToken, deadlineAt }) {
      const room = requireRoom(code);
      requireHost(room, hostToken);
      if (room.status !== 'voting') throw makeAppError('VOTING_CLOSED');

      const deadlineCheck = validateDeadline(deadlineAt, nowFn(), settings.max_deadline_hours);
      if (!deadlineCheck.ok) throw makeAppError('INVALID_DEADLINE', deadlineCheck.message);

      room.voting_deadline_at = deadlineCheck.iso;
      return serializeState(room, null, hostToken);
    },

    async removeVoter({ code, hostToken, voterRef }) {
      const room = requireRoom(code);
      requireHost(room, hostToken);
      if (room.status !== 'voting') throw makeAppError('VOTING_CLOSED');

      const idx = room.votes.findIndex(
        (v) => v.round_number === room.round_number && v.id === voterRef,
      );
      if (idx === -1) throw makeAppError('VOTER_NOT_FOUND');

      room.votes.splice(idx, 1);
      return serializeState(room, null, hostToken);
    },
  };
}
