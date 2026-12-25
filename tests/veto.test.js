import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  ERROR_MESSAGES,
  buildHostUrl,
  buildShareUrl,
  computeWheelRotation,
  escapeHtml,
  formatCountdown,
  formatVotedCountLabel,
  getRoomParams,
  hasBallotSelection,
  isDeadlinePassed,
  orderRevealResults,
  parseApiError,
  shouldConfirmEmptyBallot,
  shouldShowRosterRemovalNotice,
  validateDeadline,
  validateOptions,
  validateVoterName,
} from '../src/lib/logic.js';
import { createMockApi } from '../src/lib/mockApi.js';
import { generateQrCode } from '../src/lib/qr.js';
import {
  THEME_COLORS,
  THEME_STORAGE_KEY,
  applyTheme,
  getStoredThemePref,
  normalizeThemePref,
  resolveEffectiveTheme,
} from '../src/lib/theme.js';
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

  it('parses all v1 + v2 prefixed RPC errors cleanly', () => {
    expect(parseApiError({ message: 'ALREADY_VOTED: You already locked in.' }).code).toBe(
      'ALREADY_VOTED',
    );
    expect(parseApiError({ message: 'DEADLINE_PASSED: Closed.' }).code).toBe('DEADLINE_PASSED');
    expect(parseApiError({ message: 'MAX_VOTERS_REACHED: Full.' }).code).toBe('MAX_VOTERS_REACHED');
    expect(parseApiError({ message: 'INVALID_DEADLINE: Too far.' }).code).toBe('INVALID_DEADLINE');
    expect(parseApiError({ message: 'VOTER_NOT_FOUND: Missing.' }).code).toBe('VOTER_NOT_FOUND');
    expect(parseApiError({ message: 'ROOM_EXPIRED: Expired.' }).code).toBe('ROOM_EXPIRED');
    expect(parseApiError({ message: 'RATE_LIMITED: Slow down.' }).code).toBe('RATE_LIMITED');
    expect(Object.keys(ERROR_MESSAGES).length).toBeGreaterThanOrEqual(18);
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

describe('theme, deadlines, limits, and offline QR', () => {
  it('normalizes, resolves, and applies Light/Dark/System theme preferences', () => {
    expect(normalizeThemePref('light')).toBe('light');
    expect(normalizeThemePref('dark')).toBe('dark');
    expect(normalizeThemePref('system')).toBe('system');
    expect(normalizeThemePref('sepia')).toBe('system');

    expect(resolveEffectiveTheme('system', true)).toBe('dark');
    expect(resolveEffectiveTheme('system', false)).toBe('light');
    expect(resolveEffectiveTheme('light', true)).toBe('light');
    expect(resolveEffectiveTheme('dark', false)).toBe('dark');

    const storage = createMemoryStorage();
    let metaContent = '';
    const fakeDoc = {
      documentElement: { dataset: {}, style: {} },
      querySelector: () => ({
        setAttribute: (_k, v) => {
          metaContent = v;
        },
      }),
    };

    const res = applyTheme('dark', { document: fakeDoc, storage, isSystemDark: false });
    expect(res).toEqual({ pref: 'dark', resolved: 'dark' });
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(getStoredThemePref(storage)).toBe('dark');
    expect(fakeDoc.documentElement.dataset.theme).toBe('dark');
    expect(fakeDoc.documentElement.dataset.themePref).toBe('dark');
    expect(fakeDoc.documentElement.style.colorScheme).toBe('dark');
    expect(metaContent).toBe(THEME_COLORS.dark);
  });

  it('validates voting deadlines within 168h and formats countdown', () => {
    const now = Date.parse('2026-12-25T10:00:00Z');
    expect(validateDeadline(null, now, 168).ok).toBe(true);
    expect(validateDeadline('', now, 168).iso).toBeNull();
    expect(validateDeadline(now - 1000, now, 168).code).toBe('INVALID_DEADLINE');
    expect(validateDeadline(now + 169 * 3600 * 1000, now, 168).code).toBe('INVALID_DEADLINE');

    const validIso = new Date(now + 2 * 3600 * 1000 + 15 * 60 * 1000).toISOString();
    expect(validateDeadline(validIso, now, 168).ok).toBe(true);
    expect(formatCountdown(validIso, now).label).toBe('2h 15m left');
    expect(formatCountdown(validIso, now + 3 * 3600 * 1000).expired).toBe(true);
    expect(isDeadlinePassed({ voting_deadline_at: validIso }, now)).toBe(false);
    expect(isDeadlinePassed({ voting_deadline_at: validIso }, now + 3 * 3600 * 1000)).toBe(true);
  });

  it('formats live voted count and detects ballot removal notice', () => {
    expect(formatVotedCountLabel(3, DEFAULT_LIMITS)).toBe('3 voted');
    expect(formatVotedCountLabel(12, DEFAULT_LIMITS)).toBe('12 / 50 voted');
    expect(formatVotedCountLabel(50, DEFAULT_LIMITS)).toBe('50 / 50 voted');

    expect(
      shouldShowRosterRemovalNotice(
        { code: 'abc123', round_number: 1, status: 'voting', my_vote: { has_submitted: true } },
        { code: 'abc123', round_number: 1, status: 'voting', my_vote: { has_submitted: false } },
      ),
    ).toBe(true);
    expect(
      shouldShowRosterRemovalNotice(
        { code: 'abc123', round_number: 1, status: 'voting', my_vote: { has_submitted: true } },
        { code: 'abc123', round_number: 2, status: 'voting', my_vote: { has_submitted: false } },
      ),
    ).toBe(false);
  });

  it('generates offline CSP-safe SVG QR code for share_url without host token', async () => {
    const shareUrl = buildShareUrl('k9m4x2', 'https://veto.example');
    const { svg, dataUrl } = await generateQrCode(shareUrl);
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
    expect(svg).not.toContain('host=');
    expect(dataUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
  });
});

describe('contract rules via mockApi (v1 + v2)', () => {
  it('hides votes before reveal, enforces single veto on refresh, and keeps expiry OFF by default', async () => {
    const api = createMockApi();
    const created = await api.createRoom({
      title: 'Lunch',
      options: ['Tacos', 'Ramen', 'Pizza'],
    });
    const [tacos, ramen, pizza] = created.options;

    expect(created.expiry_enabled).toBe(false);
    expect(created.expires_at).toBeNull();

    const voterA = 'voter-token-aaaa-1111';
    const voterB = 'voter-token-bbbb-2222';

    await api.submitVote({
      code: created.code,
      voterToken: voterA,
      voterName: 'Asha',
      vetoedOptionId: ramen.id,
      thumbedOptionIds: [tacos.id],
    });

    await expect(
      api.submitVote({
        code: created.code,
        voterToken: voterA,
        voterName: 'Asha',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [],
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_VOTED' });

    const prePeek = await api.getRoomState({
      code: created.code,
      voterToken: voterB,
      hostToken: null,
    });
    expect(prePeek.status).toBe('voting');
    expect(prePeek.reveal).toBeNull();
    expect(prePeek.expiry_enabled).toBe(false);
    expect(prePeek.expires_at).toBeNull();
    expect(prePeek.limits.max_voters_per_round).toBe(50);
    expect(prePeek.host_roster).toBeNull();
    expect(prePeek.voter_count).toBe(1);
    expect(prePeek.submitted_names).toEqual(['Asha']);
    expect(prePeek.my_vote.has_submitted).toBe(false);

    // Host sees roster names/refs ONLY — zero picks and zero token hashes
    const hostPeek = await api.getRoomState({
      code: created.code,
      voterToken: null,
      hostToken: created.host_token,
    });
    expect(hostPeek.is_host).toBe(true);
    expect(hostPeek.host_roster).toHaveLength(1);
    expect(Object.keys(hostPeek.host_roster[0]).sort()).toEqual([
      'submitted_at',
      'voter_name',
      'voter_ref',
    ]);

    await expect(
      api.submitVote({
        code: created.code,
        voterToken: voterB,
        voterName: 'Dev',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [pizza.id],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_VOTE' });

    await expect(
      api.revealRoom({ code: created.code, hostToken: 'wrong-host' }),
    ).rejects.toMatchObject({ code: 'NOT_HOST' });

    const revealed = await api.revealRoom({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(revealed.status).toBe('revealed');
    expect(revealed.reveal.outcome).toBe('winner');
    expect(revealed.reveal.winner_option_id).toBe(tacos.id);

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

  it('enforces deadline, remove_voter (zero picks leaked + re-vote), and max voters cap', async () => {
    let clock = Date.parse('2026-12-25T10:00:00Z');
    const api = createMockApi({ now: () => clock, maxVotersPerRound: 2 });
    const created = await api.createRoom({
      title: 'Team lunch',
      options: ['Tacos', 'Ramen', 'Pizza'],
    });
    const [tacos, ramen, pizza] = created.options;

    // Host sets a 1-hour deadline
    const deadlineIso = new Date(clock + 3600 * 1000).toISOString();
    const withDeadline = await api.setRoomDeadline({
      code: created.code,
      hostToken: created.host_token,
      deadlineAt: deadlineIso,
    });
    expect(withDeadline.voting_deadline_at).toBe(deadlineIso);

    // Non-host cannot change deadline
    await expect(
      api.setRoomDeadline({
        code: created.code,
        hostToken: 'nope-wrong-token',
        deadlineAt: null,
      }),
    ).rejects.toMatchObject({ code: 'NOT_HOST' });

    // Two voters hit the room cap
    const tokA = 'voter-token-aaaa-1111';
    const tokB = 'voter-token-bbbb-2222';
    const tokC = 'voter-token-cccc-3333';

    await api.submitVote({
      code: created.code,
      voterToken: tokA,
      voterName: 'Asha',
      vetoedOptionId: tacos.id,
      thumbedOptionIds: [pizza.id],
    });
    await api.submitVote({
      code: created.code,
      voterToken: tokB,
      voterName: 'Dev',
      vetoedOptionId: ramen.id,
      thumbedOptionIds: [pizza.id],
    });
    await expect(
      api.submitVote({
        code: created.code,
        voterToken: tokC,
        voterName: 'Sam',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [],
      }),
    ).rejects.toMatchObject({ code: 'MAX_VOTERS_REACHED' });

    // Host removes Asha without seeing her picks -> Asha can vote again
    const hostState = await api.getRoomState({
      code: created.code,
      voterToken: null,
      hostToken: created.host_token,
    });
    const ashaRef = hostState.host_roster.find((r) => r.voter_name === 'Asha').voter_ref;

    const afterRemove = await api.removeVoter({
      code: created.code,
      hostToken: created.host_token,
      voterRef: ashaRef,
    });
    expect(afterRemove.voter_count).toBe(1);
    expect(afterRemove.reveal).toBeNull();
    expect(afterRemove.submitted_names).toEqual(['Dev']);

    // Advance past deadline -> voting blocked with DEADLINE_PASSED (no auto-reveal!)
    clock += 2 * 3600 * 1000;
    await expect(
      api.submitVote({
        code: created.code,
        voterToken: tokA,
        voterName: 'Asha',
        vetoedOptionId: pizza.id,
        thumbedOptionIds: [],
      }),
    ).rejects.toMatchObject({ code: 'DEADLINE_PASSED' });

    // Rerun clears stale deadline and keeps prior round intact
    const rerun = await api.resetRoom({
      code: created.code,
      hostToken: created.host_token,
    });
    expect(rerun.round_number).toBe(2);
    expect(rerun.voting_deadline_at).toBeNull();
    expect(rerun.voter_count).toBe(0);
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
