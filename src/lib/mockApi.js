import {
  DEFAULT_TITLE,
  makeAppError,
  pickRoast,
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
 * In-memory mirror of docs/contract.md used for unit tests and `?demo=1` local previews.
 * Enforces the exact same pre-reveal secrecy, single-veto-per-round, and host-token checks.
 */
export function createMockApi() {
  const rooms = new Map();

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
      is_host: isHost,
      voter_count: roundVotes.length,
      submitted_names: roundVotes.map((v) => v.voter_name),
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
    return room;
  }

  function requireHost(room, hostToken) {
    if (!hostToken || hostToken !== room.host_token) {
      throw makeAppError('NOT_HOST');
    }
  }

  return {
    isDemo: true,
    async createRoom({ title, options }) {
      const check = validateOptions(options);
      if (!check.ok) throw makeAppError('INVALID_OPTIONS', check.message);

      let code = randomCode();
      while (rooms.has(code)) code = randomCode();

      const room = {
        code,
        title: String(title ?? '').trim().slice(0, 80) || DEFAULT_TITLE,
        status: 'voting',
        round_number: 1,
        created_at: new Date().toISOString(),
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
      if (!voterToken || String(voterToken).length < 16) {
        throw makeAppError('INVALID_VOTE', 'Missing voter token.');
      }

      const nameCheck = validateVoterName(voterName);
      if (!nameCheck.ok) throw makeAppError('INVALID_NAME');

      const already = room.votes.find(
        (v) => v.round_number === room.round_number && v.voter_token === voterToken,
      );
      if (already) throw makeAppError('ALREADY_VOTED');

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
        round_number: room.round_number,
        voter_token: voterToken,
        voter_name: nameCheck.name,
        vetoed_option_id: vetoId,
        thumbed_option_ids: thumbs,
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
      room.outcome = null;
      room.winner_option_id = null;
      room.tied_option_ids = [];
      room.tie_spin_used = false;
      room.roast_line = null;

      return serializeState(room, null, hostToken);
    },
  };
}
