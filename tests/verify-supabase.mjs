/**
 * Live Supabase backend security & M3 contract verification for Veto (MAU-10 / MAU-32).
 * Usage:
 *   VITE_SUPABASE_URL=... VITE_SUPABASE_ANON_KEY=... node tests/verify-supabase.mjs
 */
import assert from 'node:assert/strict';

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY;

if (!SUPABASE_URL || !ANON_KEY) {
  console.error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY env vars.');
  process.exit(1);
}

function headers(extra = {}) {
  return {
    apikey: ANON_KEY,
    Authorization: `Bearer ${ANON_KEY}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function rpc(name, params) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(params),
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

async function expectRpcError(name, params, expectedCode) {
  const res = await rpc(name, params);
  assert.equal(res.ok, false, `Expected ${name} to fail with ${expectedCode}, got ${res.status}`);
  const msg = String(res.body?.message ?? JSON.stringify(res.body));
  assert.ok(
    msg.startsWith(`${expectedCode}:`) || msg.includes(expectedCode),
    `Expected error code ${expectedCode} from ${name}, got: ${msg}`,
  );
}

const createdCodes = [];

async function main() {
  // 1. Direct table access via PostgREST MUST be denied for anon on every table
  for (const table of [
    'rooms',
    'options',
    'ballots',
    'vetoes',
    'thumbs_ups',
    'app_settings',
    'rate_limit_buckets',
  ]) {
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=*`, {
      method: 'GET',
      headers: headers({ Prefer: 'count=exact' }),
    });
    assert.ok(
      getRes.status === 401 || getRes.status === 403,
      `Expected direct GET /rest/v1/${table} to be denied, got ${getRes.status}`,
    );

    const postRes = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({}),
    });
    assert.ok(
      postRes.status === 401 || postRes.status === 403,
      `Expected direct POST /rest/v1/${table} to be denied, got ${postRes.status}`,
    );
  }
  console.log('PASS: Direct table SELECT/INSERT denied for anon across all 7 tables.');

  // 2. Internal helper RPCs must not be callable by anon
  for (const helper of [
    ['_hash_token', { p_token: 'abc' }],
    ['_get_setting_bool', { p_key: 'room_expiry_enabled', p_default: false }],
    ['_get_setting_int', { p_key: 'max_voters_per_round', p_default: 50 }],
    ['_check_rate_limit', { p_action: 'create_room', p_limit_per_min: 1 }],
  ]) {
    const helperRes = await rpc(helper[0], helper[1]);
    assert.equal(helperRes.ok, false, `Internal helper ${helper[0]} must not be callable by anon`);
  }
  console.log('PASS: Internal helper functions are not executable by anon.');

  // 3. create_room backward compatibility, deadline validation, and expiry-OFF default
  await expectRpcError('create_room', { p_title: 'Bad', p_options: ['One', 'Two'] }, 'INVALID_OPTIONS');
  await expectRpcError(
    'create_room',
    { p_title: 'Dupes', p_options: ['Tacos', 'tacos', 'Pizza'] },
    'INVALID_OPTIONS',
  );
  await expectRpcError(
    'create_room',
    {
      p_title: 'Past deadline',
      p_options: ['Tacos', 'Ramen', 'Pizza'],
      p_deadline_at: new Date(Date.now() - 60_000).toISOString(),
    },
    'INVALID_DEADLINE',
  );
  await expectRpcError(
    'create_room',
    {
      p_title: 'Too far deadline',
      p_options: ['Tacos', 'Ramen', 'Pizza'],
      p_deadline_at: new Date(Date.now() + 169 * 3600_000).toISOString(),
    },
    'INVALID_DEADLINE',
  );

  // 2-arg call (backward compatibility with v1 clients, no overload ambiguity)
  const created = await rpc('create_room', {
    p_title: 'Friday dinner?',
    p_options: ['Tacos', 'Ramen', 'Pizza'],
  });
  assert.equal(created.ok, true, `create_room failed: ${JSON.stringify(created.body)}`);
  const room = created.body;
  createdCodes.push(room.code);
  assert.equal(room.status, 'voting');
  assert.equal(room.round_number, 1);
  assert.equal(room.options.length, 3);
  assert.equal(room.voting_deadline_at, null);
  assert.equal(room.expires_at, null);
  assert.equal(room.expiry_enabled, false);
  assert.ok(room.host_token && room.host_token.length >= 16);
  const [tacos, ramen, pizza] = room.options;
  console.log(`PASS: create_room (2-arg & expiry-OFF) created ${room.code}.`);

  // 4. Vote secrecy before reveal + single veto refresh-safe + host_roster privacy
  const voterA = '11111111-1111-4111-8111-111111111111';
  const voterB = '22222222-2222-4222-8222-222222222222';

  await expectRpcError(
    'submit_vote',
    {
      p_code: room.code,
      p_voter_token: voterA,
      p_voter_name: '   ',
      p_vetoed_option_id: ramen.id,
      p_thumbed_option_ids: [],
    },
    'INVALID_NAME',
  );

  await expectRpcError(
    'submit_vote',
    {
      p_code: room.code,
      p_voter_token: voterA,
      p_voter_name: 'Asha',
      p_vetoed_option_id: ramen.id,
      p_thumbed_option_ids: [ramen.id],
    },
    'INVALID_VOTE',
  );

  const voteA = await rpc('submit_vote', {
    p_code: room.code,
    p_voter_token: voterA,
    p_voter_name: 'Asha',
    p_vetoed_option_id: ramen.id,
    p_thumbed_option_ids: [tacos.id],
  });
  assert.equal(voteA.ok, true, `submit_vote failed: ${JSON.stringify(voteA.body)}`);
  assert.equal(voteA.body.my_vote.has_submitted, true);
  assert.equal(voteA.body.my_vote.vetoed_option_id, ramen.id);
  assert.equal(voteA.body.reveal, null);
  assert.equal(voteA.body.host_roster, null);

  // Refresh-safe: same voterToken cannot cast a second veto
  await expectRpcError(
    'submit_vote',
    {
      p_code: room.code,
      p_voter_token: voterA,
      p_voter_name: 'Asha',
      p_vetoed_option_id: pizza.id,
      p_thumbed_option_ids: [],
    },
    'ALREADY_VOTED',
  );

  // Non-host state check: server_now, limits, expiry_enabled=false, host_roster=null
  const nonHostPeek = await rpc('get_room_state', {
    p_code: room.code,
    p_voter_token: voterB,
    p_host_token: null,
  });
  assert.equal(nonHostPeek.ok, true);
  assert.equal(nonHostPeek.body.is_host, false);
  assert.equal(nonHostPeek.body.host_roster, null);
  assert.equal(nonHostPeek.body.expiry_enabled, false);
  assert.equal(nonHostPeek.body.expires_at, null);
  assert.ok(nonHostPeek.body.server_now);
  assert.equal(nonHostPeek.body.limits.max_voters_per_round, 50);
  assert.equal(nonHostPeek.body.limits.max_deadline_hours, 168);

  // Host state check: host_roster has voter_ref/voter_name/submitted_at with ZERO picks/hashes
  const hostPeek = await rpc('get_room_state', {
    p_code: room.code,
    p_voter_token: voterB,
    p_host_token: room.host_token,
  });
  assert.equal(hostPeek.ok, true);
  assert.equal(hostPeek.body.is_host, true);
  assert.equal(hostPeek.body.voter_count, 1);
  assert.deepEqual(hostPeek.body.submitted_names, ['Asha']);
  assert.equal(hostPeek.body.reveal, null);
  assert.equal(hostPeek.body.host_roster.length, 1);
  const rosterKeys = Object.keys(hostPeek.body.host_roster[0]).sort();
  assert.deepEqual(rosterKeys, ['submitted_at', 'voter_name', 'voter_ref']);
  console.log('PASS: Pre-reveal secrecy, limits, and host_roster zero-leakage verified.');

  // 5. set_room_deadline & remove_voter host controls
  const futureDeadline = new Date(Date.now() + 2 * 3600_000).toISOString();
  await expectRpcError(
    'set_room_deadline',
    { p_code: room.code, p_host_token: 'wrong-host', p_deadline_at: futureDeadline },
    'NOT_HOST',
  );
  await expectRpcError(
    'set_room_deadline',
    {
      p_code: room.code,
      p_host_token: room.host_token,
      p_deadline_at: new Date(Date.now() - 10_000).toISOString(),
    },
    'INVALID_DEADLINE',
  );
  const setDl = await rpc('set_room_deadline', {
    p_code: room.code,
    p_host_token: room.host_token,
    p_deadline_at: futureDeadline,
  });
  assert.equal(setDl.ok, true);
  assert.ok(setDl.body.voting_deadline_at);

  // remove_voter
  const ashaRef = hostPeek.body.host_roster[0].voter_ref;
  await expectRpcError(
    'remove_voter',
    { p_code: room.code, p_host_token: 'wrong-host', p_voter_ref: ashaRef },
    'NOT_HOST',
  );
  await expectRpcError(
    'remove_voter',
    {
      p_code: room.code,
      p_host_token: room.host_token,
      p_voter_ref: '00000000-0000-4000-8000-000000000000',
    },
    'VOTER_NOT_FOUND',
  );
  const removed = await rpc('remove_voter', {
    p_code: room.code,
    p_host_token: room.host_token,
    p_voter_ref: ashaRef,
  });
  assert.equal(removed.ok, true);
  assert.equal(removed.body.voter_count, 0);
  assert.deepEqual(removed.body.submitted_names, []);
  assert.deepEqual(removed.body.host_roster, []);
  assert.equal(removed.body.reveal, null);

  // Asha can re-vote after host removed her ballot
  const voteA2 = await rpc('submit_vote', {
    p_code: room.code,
    p_voter_token: voterA,
    p_voter_name: 'Asha',
    p_vetoed_option_id: ramen.id,
    p_thumbed_option_ids: [tacos.id],
  });
  assert.equal(voteA2.ok, true);
  assert.equal(voteA2.body.voter_count, 1);
  console.log('PASS: set_room_deadline and remove_voter (plus re-vote) verified.');

  // 6. Host-only reveal + post-reveal locks + reset_room clears deadline
  await expectRpcError('reveal_room', { p_code: room.code, p_host_token: 'wrong-host' }, 'NOT_HOST');
  const voteB = await rpc('submit_vote', {
    p_code: room.code,
    p_voter_token: voterB,
    p_voter_name: 'Dev',
    p_vetoed_option_id: null,
    p_thumbed_option_ids: [tacos.id, pizza.id],
  });
  assert.equal(voteB.ok, true);

  const revealed = await rpc('reveal_room', { p_code: room.code, p_host_token: room.host_token });
  assert.equal(revealed.ok, true);
  assert.equal(revealed.body.status, 'revealed');
  assert.equal(revealed.body.reveal.outcome, 'winner');
  assert.equal(revealed.body.reveal.winner_option_id, tacos.id);

  await expectRpcError(
    'submit_vote',
    {
      p_code: room.code,
      p_voter_token: '33333333-3333-4333-8333-333333333333',
      p_voter_name: 'Sam',
      p_vetoed_option_id: pizza.id,
      p_thumbed_option_ids: [],
    },
    'VOTING_CLOSED',
  );
  await expectRpcError(
    'set_room_deadline',
    { p_code: room.code, p_host_token: room.host_token, p_deadline_at: null },
    'VOTING_CLOSED',
  );
  await expectRpcError(
    'remove_voter',
    {
      p_code: room.code,
      p_host_token: room.host_token,
      p_voter_ref: revealed.body.host_roster[0].voter_ref,
    },
    'VOTING_CLOSED',
  );
  console.log('PASS: Host-only reveal and post-reveal locks verified.');

  // Reset room -> round 2 -> voting_deadline_at cleared -> tie -> spin_tiebreak
  await expectRpcError('reset_room', { p_code: room.code, p_host_token: 'wrong-host' }, 'NOT_HOST');
  const reset = await rpc('reset_room', { p_code: room.code, p_host_token: room.host_token });
  assert.equal(reset.ok, true);
  assert.equal(reset.body.status, 'voting');
  assert.equal(reset.body.round_number, 2);
  assert.equal(reset.body.voter_count, 0);
  assert.equal(reset.body.voting_deadline_at, null);

  const r2Vote = await rpc('submit_vote', {
    p_code: room.code,
    p_voter_token: voterA,
    p_voter_name: 'Asha',
    p_vetoed_option_id: ramen.id,
    p_thumbed_option_ids: [tacos.id, pizza.id],
  });
  assert.equal(r2Vote.ok, true);
  assert.equal(r2Vote.body.round_number, 2);

  const tieReveal = await rpc('reveal_room', { p_code: room.code, p_host_token: room.host_token });
  assert.equal(tieReveal.ok, true);
  assert.equal(tieReveal.body.reveal.outcome, 'tie');
  assert.deepEqual(tieReveal.body.reveal.tied_option_ids, [tacos.id, pizza.id]);

  await expectRpcError('spin_tiebreak', { p_code: room.code, p_host_token: 'wrong' }, 'NOT_HOST');
  const spin1 = await rpc('spin_tiebreak', { p_code: room.code, p_host_token: room.host_token });
  assert.equal(spin1.ok, true);
  assert.equal(spin1.body.reveal.outcome, 'winner');
  assert.equal(spin1.body.reveal.tie_spin_used, true);
  assert.ok([tacos.id, pizza.id].includes(spin1.body.reveal.winner_option_id));

  const spin2 = await rpc('spin_tiebreak', { p_code: room.code, p_host_token: room.host_token });
  assert.equal(spin2.body.reveal.winner_option_id, spin1.body.reveal.winner_option_id);
  console.log('PASS: reset_room (clears deadline) and idempotent spin_tiebreak verified.');

  // 7. All vetoed -> roast (with 3-arg create_room deadline)
  const created2 = await rpc('create_room', {
    p_title: 'Roast test',
    p_options: ['A', 'B', 'C'],
    p_deadline_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.equal(created2.ok, true);
  const r2 = created2.body;
  createdCodes.push(r2.code);
  assert.ok(r2.voting_deadline_at);
  assert.equal(r2.expiry_enabled, false);
  assert.equal(r2.expires_at, null);
  const [optA, optB, optC] = r2.options;
  for (const [idx, opt] of [optA, optB, optC].entries()) {
    const vRes = await rpc('submit_vote', {
      p_code: r2.code,
      p_voter_token: `44444444-4444-4444-8444-44444444444${idx}`,
      p_voter_name: `Voter${idx}`,
      p_vetoed_option_id: opt.id,
      p_thumbed_option_ids: [],
    });
    assert.equal(vRes.ok, true);
  }
  const roastReveal = await rpc('reveal_room', { p_code: r2.code, p_host_token: r2.host_token });
  assert.equal(roastReveal.ok, true);
  assert.equal(roastReveal.body.reveal.outcome, 'all_vetoed');
  assert.ok(roastReveal.body.reveal.roast_line && roastReveal.body.reveal.roast_line.length > 0);
  console.log('PASS: 3-arg create_room with deadline and all_vetoed roast verified.');

  console.log(`ALL CHECKS PASSED (test room codes: ${createdCodes.join(', ')})`);
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
