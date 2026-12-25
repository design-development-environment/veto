/**
 * Live Supabase backend security & contract verification for Veto (MAU-10).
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
  for (const table of ['rooms', 'options', 'ballots', 'vetoes', 'thumbs_ups']) {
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
  console.log('PASS: Direct table SELECT/INSERT denied for anon across all 5 tables.');

  // 2. Internal helper RPCs must not be callable by anon
  const helperRes = await rpc('_hash_token', { p_token: 'abc' });
  assert.equal(helperRes.ok, false, 'Internal helper _hash_token must not be callable by anon');
  console.log('PASS: Internal helper functions are not executable by anon.');

  // 3. create_room validation & creation
  await expectRpcError('create_room', { p_title: 'Bad', p_options: ['One', 'Two'] }, 'INVALID_OPTIONS');
  await expectRpcError(
    'create_room',
    { p_title: 'Dupes', p_options: ['Tacos', 'tacos', 'Pizza'] },
    'INVALID_OPTIONS',
  );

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
  assert.ok(room.host_token && room.host_token.length >= 16);
  const [tacos, ramen, pizza] = room.options;
  console.log(`PASS: create_room created ${room.code} with 3 options and host_token.`);

  // 4. Vote secrecy before reveal + single veto refresh-safe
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

  // Another participant (and host) peeking pre-reveal cannot see Asha's picks
  const peekB = await rpc('get_room_state', {
    p_code: room.code,
    p_voter_token: voterB,
    p_host_token: room.host_token,
  });
  assert.equal(peekB.ok, true);
  assert.equal(peekB.body.is_host, true);
  assert.equal(peekB.body.voter_count, 1);
  assert.deepEqual(peekB.body.submitted_names, ['Asha']);
  assert.equal(peekB.body.reveal, null);
  assert.equal(peekB.body.my_vote.has_submitted, false);
  assert.equal(peekB.body.my_vote.vetoed_option_id, null);
  assert.deepEqual(peekB.body.my_vote.thumbed_option_ids, []);
  console.log('PASS: Pre-reveal secrecy and refresh-safe single veto enforced.');

  // 5. Host-only reveal + tie + spin_tiebreak + reset_room
  await expectRpcError('reveal_room', { p_code: room.code, p_host_token: 'wrong-host' }, 'NOT_HOST');

  // Voter B thumbs Tacos and Pizza, vetoes nothing -> Tacos (2 thumbs) vs Pizza (1 thumb) -> Tacos wins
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
  console.log('PASS: Host-only reveal computed winner and closed voting.');

  // Reset room -> round 2 -> tie -> spin_tiebreak
  await expectRpcError('reset_room', { p_code: room.code, p_host_token: 'wrong-host' }, 'NOT_HOST');
  const reset = await rpc('reset_room', { p_code: room.code, p_host_token: room.host_token });
  assert.equal(reset.ok, true);
  assert.equal(reset.body.status, 'voting');
  assert.equal(reset.body.round_number, 2);
  assert.equal(reset.body.voter_count, 0);

  // Same voterA gets 1 fresh veto in round 2!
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
  console.log('PASS: reset_room and idempotent spin_tiebreak verified.');

  // 6. All vetoed -> roast
  const created2 = await rpc('create_room', {
    p_title: 'Roast test',
    p_options: ['A', 'B', 'C'],
  });
  assert.equal(created2.ok, true);
  const r2 = created2.body;
  createdCodes.push(r2.code);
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
  console.log('PASS: all_vetoed roast verified.');

  console.log(`ALL CHECKS PASSED (test room codes: ${createdCodes.join(', ')})`);
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
