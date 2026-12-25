import { describe, expect, it } from 'vitest';
import {
  buildHostUrl,
  buildShareUrl,
  computeWheelRotation,
  escapeHtml,
  getRoomParams,
  hasBallotSelection,
  orderRevealResults,
  parseApiError,
  shouldConfirmEmptyBallot,
  validateOptions,
  validateVoterName,
} from '../src/lib/logic.js';
import { createMockApi } from '../src/lib/mockApi.js';
import {
  getHostToken,
  getOrCreateVoterToken,
  saveHostToken,
  stripHostHashFromUrl,
} from '../src/lib/tokens.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

describe('validation and helpers', () => {
  it('accepts 3 to 8 unique non-empty options', () => {
    const ok = validateOptions(['Tacos', 'Ramen', 'Pizza']);
    expect(ok.ok).toBe(true);
    expect(ok.options).toEqual(['Tacos', 'Ramen', 'Pizza']);

    expect(validateOptions(['Tacos', 'Ramen']).ok).toBe(false);
    expect(validateOptions(['1', '2', '3', '4', '5', '6', '7', '8', '9']).ok).toBe(false);
    expect(validateOptions(['Tacos', 'tacos', 'Pizza']).ok).toBe(false);
  });

  it('validates voter name cleanly', () => {
    expect(validateVoterName('  Asha  ')).toEqual({
      ok: true,
      code: null,
      message: '',
      name: 'Asha',
    });
    expect(validateVoterName('   ').ok).toBe(false);
  });

  it('escapes HTML to prevent XSS', () => {
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;',
    );
  });

  it('parses room code and strips #host token cleanly', () => {
    const parsed = getRoomParams({
      search: '?room=AbC123&demo=1',
      hash: '#host=secretHostToken123',
    });
    expect(parsed.code).toBe('abc123');
    expect(parsed.hostTokenFromHash).toBe('secretHostToken123');
    expect(parsed.demo).toBe(true);

    let replaced = null;
    stripHostHashFromUrl({
      location: { pathname: '/', search: '?room=abc123', hash: '#host=secretHostToken123' },
      history: {
        replaceState: (_a, _b, url) => {
          replaced = url;
        },
      },
    });
    expect(replaced).toBe('/?room=abc123');
  });

  it('keeps share URL free of host tokens', () => {
    const share = buildShareUrl('abc123', 'https://veto.example');
    expect(share).toBe('https://veto.example/?room=abc123');
    expect(share).not.toContain('host');

    const host = buildHostUrl('abc123', 'tok_xyz', 'https://veto.example');
    expect(host).toBe('https://veto.example/?room=abc123#host=tok_xyz');
  });

  it('persists voter and host tokens across refreshes', () => {
    const storage = createMemoryStorage();
    const first = getOrCreateVoterToken('room1', storage);
    const second = getOrCreateVoterToken('room1', storage);
    expect(first).toBe(second);

    saveHostToken('room1', 'host_abc', storage);
    expect(getHostToken('room1', storage)).toBe('host_abc');
  });

  it('parses prefixed RPC errors cleanly', () => {
    const err = parseApiError({ message: 'ALREADY_VOTED: You already locked in.' });
    expect(err.code).toBe('ALREADY_VOTED');
    expect(err.message).toMatch(/already locked/i);
  });

  it('computes wheel landing angle targeting chosen winner', () => {
    const opts = [{ option_id: 'a' }, { option_id: 'b' }, { option_id: 'c' }];
    const deg = computeWheelRotation(opts, 'b', 0, 5);
    expect(deg % 360).toBe(180);
  });

  it('orders vetoed before survivors', () => {
    const ordered = orderRevealResults(
      [
        { option_id: '1', is_vetoed: false, thumbs_count: 1 },
        { option_id: '2', is_vetoed: true, thumbs_count: 2 },
        { option_id: '3', is_vetoed: false, thumbs_count: 3 },
      ],
      '3',
    );
    expect(ordered.vetoed.map((r) => r.option_id)).toEqual(['2']);
    expect(ordered.survivors.map((r) => r.option_id)).toEqual(['3', '1']);
  });

  it('guards against accidental empty ballot submission', () => {
    expect(hasBallotSelection(null, [])).toBe(false);
    expect(hasBallotSelection(null, new Set())).toBe(false);
    expect(hasBallotSelection('opt-1', [])).toBe(true);
    expect(hasBallotSelection(null, ['opt-2'])).toBe(true);
    expect(hasBallotSelection(null, new Set(['opt-2']))).toBe(true);

    expect(shouldConfirmEmptyBallot(null, new Set(), false)).toBe(true);
    expect(shouldConfirmEmptyBallot(null, new Set(), true)).toBe(false);
    expect(shouldConfirmEmptyBallot('opt-1', new Set(), false)).toBe(false);
    expect(shouldConfirmEmptyBallot(null, new Set(['opt-2']), false)).toBe(false);
  });
});

describe('contract rules via mockApi', () => {
  it('hides votes before reveal, enforces single veto on refresh, and picks winner', async () => {
    const api = createMockApi();
    const created = await api.createRoom({
      title: 'Lunch',
      options: ['Tacos', 'Ramen', 'Pizza'],
    });
    const [tacos, ramen, pizza] = created.options;

    const voterA = 'voter-token-aaaa-1111';
    const voterB = 'voter-token-bbbb-2222';

    await api.submitVote({
      code: created.code,
      voterToken: voterA,
      voterName: 'Asha',
      vetoedOptionId: ramen.id,
      thumbedOptionIds: [tacos.id],
    });

    // Refreshing cannot grant a second veto.
    await expect(
      api.submitVote({
        code: created.code,
        voterToken: voterA,
        voterName: 'Asha',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [],
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_VOTED' });

    // Voter B peeks pre-reveal — must see zero picks or per-option counts!
    const prePeek = await api.getRoomState({
      code: created.code,
      voterToken: voterB,
      hostToken: null,
    });
    expect(prePeek.status).toBe('voting');
    expect(prePeek.reveal).toBeNull();
    expect(prePeek.voter_count).toBe(1);
    expect(prePeek.submitted_names).toEqual(['Asha']);
    expect(prePeek.my_vote.has_submitted).toBe(false);

    // Cannot thumbs-up the option you veto.
    await expect(
      api.submitVote({
        code: created.code,
        voterToken: voterB,
        voterName: 'Dev',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [pizza.id],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_VOTE' });

    // Non-host cannot reveal.
    await expect(
      api.revealRoom({ code: created.code, hostToken: 'wrong-host' }),
    ).rejects.toMatchObject({ code: 'NOT_HOST' });

    // Host reveals -> Tacos wins.
    const revealed = await api.revealRoom({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(revealed.status).toBe('revealed');
    expect(revealed.reveal.outcome).toBe('winner');
    expect(revealed.reveal.winner_option_id).toBe(tacos.id);

    // Voting after reveal is closed.
    await expect(
      api.submitVote({
        code: created.code,
        voterToken: voterB,
        voterName: 'Dev',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [],
      }),
    ).rejects.toMatchObject({ code: 'VOTING_CLOSED' });
  });

  it('handles tie -> spin_tiebreak idempotently', async () => {
    const api = createMockApi();
    const created = await api.createRoom({
      title: 'Movie',
      options: ['Dune', 'Heat', 'Alien'],
    });
    const [dune, heat, alien] = created.options;

    await api.submitVote({
      code: created.code,
      voterToken: 'voter-token-cccc-3333',
      voterName: 'Sam',
      vetoedOptionId: alien.id,
      thumbedOptionIds: [dune.id, heat.id],
    });

    const revealed = await api.revealRoom({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(revealed.reveal.outcome).toBe('tie');
    expect(revealed.reveal.tied_option_ids).toEqual([dune.id, heat.id]);

    const spun1 = await api.spinTiebreak({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(spun1.reveal.outcome).toBe('winner');
    expect(spun1.reveal.tie_spin_used).toBe(true);
    expect([dune.id, heat.id]).toContain(spun1.reveal.winner_option_id);

    const spun2 = await api.spinTiebreak({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(spun2.reveal.winner_option_id).toBe(spun1.reveal.winner_option_id);
  });

  it('handles all vetoed -> roast -> reset_room grants a fresh veto next round', async () => {
    const api = createMockApi();
    const created = await api.createRoom({
      title: 'Dinner',
      options: ['A', 'B', 'C'],
    });
    const [a, b, c] = created.options;
    const tokA = 'voter-token-1111-aaaa';

    await api.submitVote({
      code: created.code,
      voterToken: tokA,
      voterName: 'Asha',
      vetoedOptionId: a.id,
      thumbedOptionIds: [],
    });
    await api.submitVote({
      code: created.code,
      voterToken: 'voter-token-2222-bbbb',
      voterName: 'Dev',
      vetoedOptionId: b.id,
      thumbedOptionIds: [],
    });
    await api.submitVote({
      code: created.code,
      voterToken: 'voter-token-3333-cccc',
      voterName: 'Sam',
      vetoedOptionId: c.id,
      thumbedOptionIds: [],
    });

    const revealed = await api.revealRoom({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(revealed.reveal.outcome).toBe('all_vetoed');
    expect(revealed.reveal.roast_line).toBeTruthy();

    const reset = await api.resetRoom({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(reset.status).toBe('voting');
    expect(reset.round_number).toBe(2);

    // Same voter token gets exactly 1 fresh veto in round 2!
    const r2 = await api.submitVote({
      code: created.code,
      voterToken: tokA,
      voterName: 'Asha',
      vetoedOptionId: b.id,
      thumbedOptionIds: [a.id],
    });
    expect(r2.voter_count).toBe(1);
    expect(r2.my_vote.has_submitted).toBe(true);
  });
});
