import { createDefaultApi, isSupabaseConfigured } from './lib/api.js';
import {
  DEFAULT_TITLE,
  MAX_NAME_LENGTH,
  MAX_OPTIONS,
  MAX_OPTION_LENGTH,
  MAX_TITLE_LENGTH,
  MIN_OPTIONS,
  buildShareUrl,
  computeWheelRotation,
  escapeHtml,
  getRoomParams,
  orderRevealResults,
  parseApiError,
  pickRoast,
  scrambleText,
  shouldConfirmEmptyBallot,
  validateOptions,
  validateVoterName,
} from './lib/logic.js';
import { createMockApi } from './lib/mockApi.js';
import {
  getHostToken,
  getOrCreateVoterToken,
  saveHostToken,
  stripHostHashFromUrl,
} from './lib/tokens.js';
import { renderSpinWheelSvg } from './components/wheel.js';

const POLL_INTERVAL_MS = 4000;
const appEl = document.getElementById('app');
const prefersReducedMotion =
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

let api = createDefaultApi();
let pollTimer = null;
let animTimers = [];
let wheelRotationDeg = 0;

const state = {
  screen: 'create', // 'create' | 'loading' | 'room' | 'error'
  createMode: 'list', // 'list' (Option A) | 'deck' (Option B)
  title: '',
  draftOptions: ['', '', ''],
  submitting: false,
  error: '',
  copied: false,
  demo: false,

  // Active room
  code: '',
  room: null,
  voterToken: null,
  hostToken: null,
  justCreated: false,

  // Vote draft
  voterName: '',
  draftVetoId: null,
  draftThumbs: new Set(),
  confirmEmptyBallot: false,

  // Reveal animation tracking per room:round
  revealedKey: null,
  knockoutShown: 0,
  showOutcome: false,
  spinning: false,
};

function clearTimers() {
  for (const id of animTimers) clearTimeout(id);
  animTimers = [];
}

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function schedulePolling() {
  stopPolling();
  if (!state.code || !state.room) return;
  const shouldPoll =
    state.room.status === 'voting' ||
    (state.room.status === 'revealed' && state.room.reveal?.outcome === 'tie');
  if (!shouldPoll || state.spinning) return;

  pollTimer = setInterval(async () => {
    if (document.visibilityState === 'hidden' || state.submitting || state.spinning) return;
    try {
      const next = await api.getRoomState({
        code: state.code,
        voterToken: state.voterToken,
        hostToken: state.hostToken,
      });
      const changed =
        next.status !== state.room.status ||
        next.round_number !== state.room.round_number ||
        next.voter_count !== state.room.voter_count ||
        next.reveal?.outcome !== state.room.reveal?.outcome ||
        next.reveal?.winner_option_id !== state.room.reveal?.winner_option_id;

      if (changed) {
        applyRoomUpdate(next);
      }
    } catch {
      // Quiet retry on transient polling hiccups.
    }
  }, POLL_INTERVAL_MS);
}

function applyRoomUpdate(nextRoom) {
  const prevRound = state.room?.round_number;
  state.room = nextRoom;

  // Reset draft vote cleanly when host starts a new round.
  if (prevRound !== undefined && nextRoom.round_number !== prevRound) {
    state.draftVetoId = null;
    state.draftThumbs = new Set();
    state.confirmEmptyBallot = false;
    state.revealedKey = null;
    state.knockoutShown = 0;
    state.showOutcome = false;
    state.error = '';
    clearTimers();
  }

  state.screen = 'room';
  if (nextRoom.status === 'revealed') {
    const key = `${nextRoom.code}:${nextRoom.round_number}:${nextRoom.reveal?.outcome}:${nextRoom.reveal?.winner_option_id ?? ''}`;
    if (state.revealedKey !== key) {
      state.revealedKey = key;
      const vetoedCount = (nextRoom.reveal?.results ?? []).filter((r) => r.is_vetoed).length;
      if (prefersReducedMotion || vetoedCount === 0 || nextRoom.reveal?.tie_spin_used) {
        state.knockoutShown = vetoedCount;
        state.showOutcome = true;
      } else {
        state.knockoutShown = 0;
        state.showOutcome = false;
        runKnockoutSequence(vetoedCount);
      }
    }
  } else {
    state.revealedKey = null;
    state.knockoutShown = 0;
    state.showOutcome = false;
  }

  render();
  schedulePolling();
}

function runKnockoutSequence(totalVetoed) {
  clearTimers();
  for (let i = 1; i <= totalVetoed; i += 1) {
    const tid = setTimeout(() => {
      state.knockoutShown = i;
      render();
    }, i * 520);
    animTimers.push(tid);
  }
  const finalTid = setTimeout(() => {
    state.showOutcome = true;
    render();
    runDecodeReveal();
  }, totalVetoed * 520 + 420);
  animTimers.push(finalTid);
}

function runDecodeReveal() {
  if (prefersReducedMotion) return;
  const el = document.getElementById('winner-decode');
  if (!el) return;
  const target = el.dataset.final ?? '';
  if (!target) return;

  const steps = 14;
  for (let s = 1; s <= steps; s += 1) {
    const tid = setTimeout(() => {
      const node = document.getElementById('winner-decode');
      if (!node) return;
      node.textContent = s === steps ? target : scrambleText(target, s / steps);
    }, s * 48);
    animTimers.push(tid);
  }
}

function renderTopbar(badgeHtml = '') {
  return `
    <header class="topbar">
      <a href="/" class="brand" id="nav-home" aria-label="Veto home">
        <span class="brand-mark" aria-hidden="true">V</span>
        <span class="brand-word">VETO</span>
      </a>
      ${badgeHtml}
    </header>
  `;
}

function renderDemoBanner() {
  if (!state.demo) return '';
  return `<div class="banner banner--demo" role="status">Demo mode (local memory only — not saved to Supabase).</div>`;
}

function renderErrorBanner() {
  if (!state.error) return '';
  return `<div class="banner banner--error" role="alert">${escapeHtml(state.error)}</div>`;
}

function renderCreateScreen() {
  const filledCount = state.draftOptions.filter((o) => o.trim().length > 0).length;
  const canSubmit = filledCount >= MIN_OPTIONS && filledCount <= MAX_OPTIONS && !state.submitting;
  const canAdd = state.draftOptions.length < MAX_OPTIONS;
  const canRemove = state.draftOptions.length > MIN_OPTIONS;
  const missingConfig = !state.demo && !isSupabaseConfigured();

  const optionInputs =
    state.createMode === 'deck'
      ? `
        <div class="deck">
          ${state.draftOptions
            .map(
              (val, idx) => `
              <div class="deck-card">
                <div class="deck-card__head">
                  <span class="option-index">${idx + 1}</span>
                  ${
                    canRemove
                      ? `<button type="button" class="btn btn--icon" data-remove="${idx}" aria-label="Remove option ${idx + 1}">×</button>`
                      : `<span class="muted-sm">#${idx + 1}</span>`
                  }
                </div>
                <input
                  type="text"
                  class="deck-card__input"
                  data-option="${idx}"
                  maxlength="${MAX_OPTION_LENGTH}"
                  placeholder="${optionPlaceholder(idx)}"
                  value="${escapeHtml(val)}"
                  aria-label="Option ${idx + 1}"
                />
              </div>
            `,
            )
            .join('')}
        </div>
      `
      : `
        <div class="stack-sm">
          ${state.draftOptions
            .map(
              (val, idx) => `
              <div class="option-row">
                <span class="option-index" aria-hidden="true">${idx + 1}</span>
                <input
                  type="text"
                  class="input"
                  data-option="${idx}"
                  maxlength="${MAX_OPTION_LENGTH}"
                  placeholder="${optionPlaceholder(idx)}"
                  value="${escapeHtml(val)}"
                  aria-label="Option ${idx + 1}"
                />
                ${
                  canRemove
                    ? `<button type="button" class="btn btn--icon" data-remove="${idx}" aria-label="Remove option ${idx + 1}">×</button>`
                    : ''
                }
              </div>
            `,
            )
            .join('')}
        </div>
      `;

  return `
    ${renderTopbar(`<span class="pill pill--gold">${filledCount} of ${MAX_OPTIONS} options</span>`)}
    ${renderDemoBanner()}
    ${
      missingConfig
        ? `<div class="banner banner--error" role="alert">
            <span>Supabase isn't configured yet on this build. <a href="/?demo=1">Try local demo mode →</a></span>
          </div>`
        : ''
    }

    <section class="stack-sm">
      <h1 class="display display--xl">Start a veto</h1>
      <p class="lede">${
        state.createMode === 'deck'
          ? 'Add options one by one. Everyone gets <strong>one secret veto</strong> and unlimited thumbs up.'
          : 'Pick 3–8 options, send one link. Everyone gets <strong>one secret veto</strong> and unlimited thumbs up.'
      }</p>
    </section>

    <div class="mode-toggle" role="group" aria-label="Builder layout">
      <button type="button" class="mode-btn" id="mode-list" aria-pressed="${state.createMode === 'list'}">List Builder</button>
      <button type="button" class="mode-btn" id="mode-deck" aria-pressed="${state.createMode === 'deck'}">Card Stack</button>
    </div>

    <form class="card" id="create-form" novalidate>
      <div class="field">
        <label class="label" for="room-title">What are we deciding? (optional)</label>
        <input
          id="room-title"
          class="input"
          type="text"
          maxlength="${MAX_TITLE_LENGTH}"
          placeholder="Friday dinner? Movie night?"
          value="${escapeHtml(state.title)}"
        />
      </div>

      <div class="field">
        <div class="row">
          <span class="label">Options (${MIN_OPTIONS}–${MAX_OPTIONS})</span>
          <span class="muted-sm">Unique picks only</span>
        </div>
        ${optionInputs}
      </div>

      <button type="button" class="btn btn--ghost" id="add-option" ${canAdd ? '' : 'disabled'}>
        ${canAdd ? '+ Add another' : `Max ${MAX_OPTIONS} options reached`}
      </button>

      ${renderErrorBanner()}

      <button type="submit" class="btn btn--primary" id="create-submit" ${canSubmit ? '' : 'disabled'}>
        ${state.submitting ? 'Creating link…' : 'Create veto → get link'}
      </button>
      <p class="muted-sm center" id="create-helper">${
        filledCount < MIN_OPTIONS
          ? `Need ${MIN_OPTIONS - filledCount} more to start`
          : 'No accounts. No app download. Picks stay secret until reveal.'
      }</p>
    </form>

    <p class="footer-note">Built for indecisive group chats · Veto</p>
  `;
}

function optionPlaceholder(idx) {
  const samples = [
    'Tacos down the street',
    'Late-night ramen',
    'Wood-fired pizza',
    'Thai takeout',
    'Burgers & shakes',
    'Sushi conveyor',
    'Indian curry',
    'Breakfast for dinner',
  ];
  return samples[idx % samples.length];
}

function renderShareCard() {
  const shareUrl = buildShareUrl(state.code, window.location.origin, state.demo);
  return `
    <section class="card card--teal" aria-label="Share link">
      <div class="row">
        <span class="eyebrow">Host link ready</span>
        <span class="pill pill--teal">Round ${state.room.round_number}</span>
      </div>
      <div class="share-box">
        <input type="text" class="input" id="share-url-input" readonly value="${escapeHtml(shareUrl)}" aria-label="Shareable room link" />
        <button type="button" class="btn btn--teal btn--sm" id="copy-link-btn">
          ${state.copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <p class="muted-sm">Drop this link in the group chat. Your host key stays private on this device.</p>
    </section>
  `;
}

function renderVoteScreen() {
  const { room } = state;
  const submitted = room.my_vote?.has_submitted === true;
  const hasDraftVeto = Boolean(state.draftVetoId);
  const canReveal = room.is_host && room.voter_count >= 1 && !state.submitting;

  const badge = submitted
    ? `<span class="pill pill--success">Veto used</span>`
    : `<span class="pill pill--accent">${hasDraftVeto ? 'Vetoes left: 0' : 'Vetoes left: 1'}</span>`;

  const votersHtml =
    room.voter_count === 0
      ? `<p class="muted-sm">Nobody has locked in yet. Go first!</p>`
      : `<div class="voter-chips">${room.submitted_names
          .map((n) => `<span class="pill">✓ ${escapeHtml(n)}</span>`)
          .join('')}</div>`;

  const myReceiptHtml = submitted
    ? `
      <section class="card card--gold" data-screen="vote-locked">
        <span class="pill pill--ink">Veto used &amp; locked</span>
        <h2 class="display display--lg">You're in, ${escapeHtml(room.my_vote.voter_name)}.</h2>
        <p class="lede">Picks stay secret until the host hits <strong>Reveal</strong>. Refreshing won't give a second veto.</p>
        <div class="stack-sm">
          ${(() => {
            const rows = room.options
              .map((opt) => {
                const isVeto = room.my_vote.vetoed_option_id === opt.id;
                const isThumb = room.my_vote.thumbed_option_ids?.includes(opt.id);
                if (!isVeto && !isThumb) return '';
                return `<div class="row">
                  <span>${escapeHtml(opt.label)}</span>
                  <span class="pill ${isVeto ? 'pill--accent' : 'pill--teal'}">${isVeto ? 'VETOED' : '👍 Liked'}</span>
                </div>`;
              })
              .join('');
            return rows || `<p class="muted-sm">No veto or thumbs up used this round.</p>`;
          })()}
        </div>
      </section>
    `
    : '';

  const votingFormHtml = submitted
    ? ''
    : room.options.length === 0
      ? `<section class="card"><p class="lede">No options yet — ask the host to start the round.</p></section>`
      : `
      <form class="card" id="vote-form" novalidate>
        <div class="field">
          <label class="label" for="voter-name">What should we call you?</label>
          <input
            id="voter-name"
            class="input"
            type="text"
            enterkeyhint="done"
            maxlength="${MAX_NAME_LENGTH}"
            placeholder="e.g. Sam"
            value="${escapeHtml(state.voterName)}"
            required
          />
        </div>

        <div class="row">
          <span class="label">Cast your veto</span>
          <span class="pill ${hasDraftVeto ? 'pill--accent' : ''}">
            ${hasDraftVeto ? 'Veto used (tap to undo)' : 'One veto. Thumbs up what you like.'}
          </span>
        </div>

        <div class="vote-list">
          ${room.options
            .map((opt) => {
              const isVeto = state.draftVetoId === opt.id;
              const isThumb = state.draftThumbs.has(opt.id);
              return `
                <div class="vote-card ${isVeto ? 'vote-card--vetoed' : isThumb ? 'vote-card--thumbed' : ''}">
                  <span class="vote-card__label">${escapeHtml(opt.label)}</span>
                  <div class="vote-actions">
                    <button
                      type="button"
                      class="chip-btn chip-btn--thumb"
                      data-thumb="${escapeHtml(opt.id)}"
                      aria-pressed="${isThumb}"
                      aria-label="Thumbs up ${escapeHtml(opt.label)}"
                      ${isVeto ? 'disabled' : ''}
                    >👍</button>
                    <button
                      type="button"
                      class="chip-btn chip-btn--veto"
                      data-veto="${escapeHtml(opt.id)}"
                      aria-pressed="${isVeto}"
                      aria-label="Veto ${escapeHtml(opt.label)}"
                    >${isVeto ? 'Vetoed ✓' : 'VETO'}</button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>

        ${
          state.confirmEmptyBallot
            ? `<div class="banner banner--demo" role="status">No veto or thumbs up picked yet. Pick an option above, or tap again to pass this round.</div>`
            : ''
        }
        ${renderErrorBanner()}

        <button type="submit" class="btn btn--primary" id="submit-vote-btn" ${state.submitting ? 'disabled' : ''}>
          ${
            state.submitting
              ? 'Saving your pick…'
              : state.confirmEmptyBallot
                ? 'Pass with no picks'
                : 'Lock in my picks'
          }
        </button>
        <p class="muted-sm center">One veto max per round. You can't thumbs-up what you veto.</p>
      </form>
    `;

  const hostControlsHtml = room.is_host
    ? `
      <section class="card">
        <div class="row">
          <span class="eyebrow">Host controls</span>
          <span class="pill pill--gold">${room.voter_count} voted</span>
        </div>
        <button type="button" class="btn btn--gold" id="reveal-btn" ${canReveal ? '' : 'disabled'}>
          ${state.submitting ? 'Revealing…' : 'Reveal'}
        </button>
        ${
          room.voter_count === 0
            ? `<p class="muted-sm center">Waiting for at least 1 vote before revealing.</p>`
            : `<p class="muted-sm center">Revealing locks voting and knocks out vetoed picks one by one.</p>`
        }
      </section>
    `
    : `<p class="muted-sm center">Waiting for the host to hit Reveal…</p>`;

  return `
    ${renderTopbar(badge)}
    ${renderDemoBanner()}
    ${room.is_host ? renderShareCard() : ''}

    <section class="stack-sm">
      <p class="eyebrow">Round ${room.round_number}</p>
      <h1 class="display display--lg">${escapeHtml(room.title || DEFAULT_TITLE)}</h1>
    </section>

    <div class="card card--secret" role="status">
      <div class="row">
        <span>🔒 <strong>Picks stay secret until the host reveals</strong></span>
        <span class="pill">${room.voter_count} in</span>
      </div>
      ${votersHtml}
    </div>

    ${myReceiptHtml}
    ${votingFormHtml}
    ${submitted ? renderErrorBanner() : ''}
    ${hostControlsHtml}
  `;
}

function renderResultsBreakdown(results, highlightId = null) {
  const { vetoed, survivors } = orderRevealResults(results, highlightId);
  const vetoedHtml = vetoed
    .map((r, idx) => {
      const shown = idx < state.knockoutShown || state.showOutcome;
      return `
        <div class="knockout-card ${shown ? 'is-shown is-out' : ''}">
          <div class="knockout-head">
            <span class="knockout-label">${escapeHtml(r.label)}</span>
            <span class="pill pill--roast">VETOED ✗</span>
          </div>
          <span class="knockout-meta">
            ${escapeHtml(r.label)} vetoed by ${r.veto_count} ${r.veto_count === 1 ? 'friend' : 'friends'} (${escapeHtml((r.vetoed_by ?? []).join(', ') || 'someone')})
            ${r.thumbs_count > 0 ? ` · 👍 ${r.thumbs_count}` : ''}
          </span>
        </div>
      `;
    })
    .join('');

  const survivorsHtml = survivors
    .map((r) => {
      const isWinner = highlightId && r.option_id === highlightId;
      return `
        <div class="knockout-card is-shown is-survivor">
          <div class="knockout-head">
            <span class="knockout-label">${isWinner ? '👑 ' : ''}${escapeHtml(r.label)}</span>
            <span class="pill ${isWinner ? 'pill--gold' : 'pill--success'}">👍 ${r.thumbs_count}</span>
          </div>
          <span class="knockout-meta">
            ${
              r.thumbed_by?.length
                ? `Liked by ${escapeHtml(r.thumbed_by.join(', '))}`
                : 'Survived with zero vetoes'
            }
          </span>
        </div>
      `;
    })
    .join('');

  return `<div class="stack-sm">${vetoedHtml}${state.showOutcome ? survivorsHtml : ''}</div>`;
}

function renderRevealScreen() {
  const { room } = state;
  const reveal = room.reveal;
  if (!reveal) return renderLoadingScreen('Tallying picks…');

  if (state.showOutcome && reveal.outcome === 'all_vetoed') {
    return renderRoastScreen();
  }
  if (state.showOutcome && reveal.outcome === 'tie') {
    return renderTieScreen();
  }

  const winner = reveal.results.find((r) => r.option_id === reveal.winner_option_id);
  const totalVetoed = reveal.results.filter((r) => r.is_vetoed).length;

  return `
    ${renderTopbar(`<span class="pill pill--gold">${state.showOutcome ? 'Winner' : `Step ${state.knockoutShown} of ${totalVetoed}`}</span>`)}
    ${renderDemoBanner()}

    <section class="stack-sm">
      <p class="eyebrow">${escapeHtml(room.title || DEFAULT_TITLE)} · Round ${room.round_number}</p>
      <h1 class="display display--lg">${state.showOutcome ? 'Reveal time!' : 'Knockouts happen one by one'}</h1>
    </section>

    ${
      state.showOutcome && winner
        ? `
          <section class="winner-hero" aria-live="assertive">
            <span class="pill pill--accent">${reveal.tie_spin_used ? `The wheel says:` : 'WINNER:'}</span>
            <h2 class="winner-title" id="winner-decode" data-final="${escapeHtml(winner.label)}">${escapeHtml(winner.label)}</h2>
            <p class="lede">${
              reveal.tie_spin_used
                ? "Tie broken! Everyone's eating good tonight."
                : `${winner.thumbs_count} ${winner.thumbs_count === 1 ? 'thumb' : 'thumbs'} up · 0 vetoes`
            }</p>
          </section>
        `
        : ''
    }

    ${renderResultsBreakdown(reveal.results, state.showOutcome ? reveal.winner_option_id : null)}
    ${renderErrorBanner()}

    ${
      state.showOutcome
        ? `
          <div class="stack-sm">
            ${
              room.is_host
                ? `<button type="button" class="btn btn--primary" id="go-again-btn" ${state.submitting ? 'disabled' : ''}>
                    ${state.submitting ? 'Resetting…' : 'Play again'}
                  </button>`
                : ''
            }
            <button type="button" class="btn btn--ghost" id="new-list-btn">Make a new Veto</button>
          </div>
        `
        : ''
    }
  `;
}

function renderTieScreen() {
  const { room } = state;
  const { reveal } = room;
  const tiedOptions = reveal.results.filter((r) => reveal.tied_option_ids.includes(r.option_id));

  return `
    ${renderTopbar(`<span class="pill pill--gold">Deadlock!</span>`)}
    ${renderDemoBanner()}

    <section class="stack-sm center">
      <p class="eyebrow">${escapeHtml(room.title || DEFAULT_TITLE)} · Round ${room.round_number}</p>
      <h1 class="display display--xl">It's a tie!</h1>
      <p class="lede">Spin for it — ${tiedOptions.length} options tied at ${tiedOptions[0]?.thumbs_count ?? 0} thumbs up.</p>
    </section>

    <section class="card">
      ${renderSpinWheelSvg(tiedOptions)}
      ${renderErrorBanner()}
      ${
        room.is_host
          ? `<button type="button" class="btn btn--gold" id="spin-btn" ${state.spinning || state.submitting ? 'disabled' : ''}>
              ${state.spinning ? 'Spinning…' : 'SPIN'}
            </button>`
          : `<p class="muted-sm center">Waiting for the host to spin the wheel…</p>`
      }
    </section>

    <section class="stack-sm">
      <p class="eyebrow">Full breakdown</p>
      ${renderResultsBreakdown(reveal.results, null)}
    </section>

    ${
      room.is_host
        ? `<button type="button" class="btn btn--ghost" id="go-again-btn">Skip &amp; go again</button>`
        : `<button type="button" class="btn btn--ghost" id="new-list-btn">Make a new Veto</button>`
    }
  `;
}

function renderRoastScreen() {
  const { room } = state;
  const { reveal } = room;
  const roast = reveal.roast_line || pickRoast(`${room.code}:${room.round_number}`);

  return `
    ${renderTopbar(`<span class="pill pill--roast">All vetoed</span>`)}
    ${renderDemoBanner()}

    <section class="card card--roast center">
      <p class="eyebrow">Ouch. · Round ${room.round_number}</p>
      <h1 class="display display--xl">EVERYONE VETOED EVERYTHING</h1>
      <p class="lede" style="font-size:17px;font-weight:700;">“${escapeHtml(roast)}”</p>
    </section>

    <section class="stack-sm">
      <p class="eyebrow">Hall of shame</p>
      ${renderResultsBreakdown(reveal.results, null)}
    </section>

    ${renderErrorBanner()}

    <div class="stack-sm">
      ${
        room.is_host
          ? `<button type="button" class="btn btn--primary" id="go-again-btn" ${state.submitting ? 'disabled' : ''}>
              ${state.submitting ? 'Resetting round…' : 'Go again — new round'}
            </button>`
          : `<p class="muted-sm center">Waiting for the host to run another round…</p>`
      }
      <button type="button" class="btn btn--ghost" id="new-list-btn">Start a fresh list</button>
    </div>
  `;
}

function renderLoadingScreen(label = 'Loading Veto…') {
  return `
    ${renderTopbar('')}
    <div class="loader">
      <div class="spinner" aria-hidden="true"></div>
      <p class="lede">${escapeHtml(label)}</p>
    </div>
  `;
}

function renderFatalErrorScreen() {
  return `
    ${renderTopbar('')}
    <section class="card">
      <h1 class="display display--lg">Well, that's awkward.</h1>
      <p class="lede">${escapeHtml(state.error || 'Could not load this room.')}</p>
      <button type="button" class="btn btn--primary" id="new-list-btn">Create a new Veto</button>
    </section>
  `;
}

function render() {
  let html = '';
  if (state.screen === 'create') {
    html = renderCreateScreen();
  } else if (state.screen === 'loading') {
    html = renderLoadingScreen();
  } else if (state.screen === 'error') {
    html = renderFatalErrorScreen();
  } else if (state.room?.status === 'revealed') {
    html = renderRevealScreen();
  } else {
    html = renderVoteScreen();
  }

  appEl.innerHTML = html;
  bindEvents();

  if (state.spinning && wheelRotationDeg > 0) {
    const rotor = document.getElementById('wheel-rotor');
    if (rotor) rotor.style.transform = `rotate(${wheelRotationDeg}deg)`;
  }
}

function goHome() {
  stopPolling();
  clearTimers();
  state.screen = 'create';
  state.code = '';
  state.room = null;
  state.hostToken = null;
  state.voterToken = null;
  state.draftVetoId = null;
  state.draftThumbs = new Set();
  state.confirmEmptyBallot = false;
  state.error = '';
  state.justCreated = false;
  const url = state.demo ? '/?demo=1' : '/';
  window.history.pushState(null, '', url);
  render();
}

function bindEvents() {
  document.getElementById('nav-home')?.addEventListener('click', (e) => {
    e.preventDefault();
    goHome();
  });

  document.getElementById('new-list-btn')?.addEventListener('click', goHome);

  // Create screen
  document.getElementById('mode-list')?.addEventListener('click', () => {
    state.createMode = 'list';
    render();
  });
  document.getElementById('mode-deck')?.addEventListener('click', () => {
    state.createMode = 'deck';
    render();
  });

  const titleInput = document.getElementById('room-title');
  titleInput?.addEventListener('input', (e) => {
    state.title = e.target.value;
  });

  document.querySelectorAll('[data-option]').forEach((input) => {
    input.addEventListener('input', (e) => {
      const idx = Number(e.target.dataset.option);
      state.draftOptions[idx] = e.target.value;
      const filled = state.draftOptions.filter((o) => o.trim().length > 0).length;
      const submitBtn = document.getElementById('create-submit');
      if (submitBtn) submitBtn.disabled = !(filled >= MIN_OPTIONS && filled <= MAX_OPTIONS);
      const pill = document.querySelector('.topbar .pill');
      if (pill) pill.textContent = `${filled} of ${MAX_OPTIONS} options`;
      const helper = document.getElementById('create-helper');
      if (helper) {
        helper.textContent =
          filled < MIN_OPTIONS
            ? `Need ${MIN_OPTIONS - filled} more to start`
            : 'No accounts. No app download. Picks stay secret until reveal.';
      }
    });
  });

  document.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.remove);
      if (state.draftOptions.length <= MIN_OPTIONS) return;
      state.draftOptions.splice(idx, 1);
      render();
    });
  });

  document.getElementById('add-option')?.addEventListener('click', () => {
    if (state.draftOptions.length >= MAX_OPTIONS) return;
    state.draftOptions.push('');
    render();
    const lastIdx = state.draftOptions.length - 1;
    document.querySelector(`[data-option="${lastIdx}"]`)?.focus();
  });

  document.getElementById('create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.submitting) return;
    const check = validateOptions(state.draftOptions);
    if (!check.ok) {
      state.error = check.message;
      render();
      return;
    }

    state.error = '';
    state.submitting = true;
    render();

    try {
      const created = await api.createRoom({
        title: state.title.trim() || DEFAULT_TITLE,
        options: check.options,
      });
      state.code = created.code;
      state.hostToken = created.host_token;
      state.voterToken = getOrCreateVoterToken(created.code);
      saveHostToken(created.code, created.host_token);
      state.justCreated = true;

      const shareUrl = buildShareUrl(created.code, window.location.origin, state.demo);
      window.history.pushState(null, '', shareUrl);

      const roomState = await api.getRoomState({
        code: created.code,
        voterToken: state.voterToken,
        hostToken: state.hostToken,
      });
      state.submitting = false;
      applyRoomUpdate(roomState);
    } catch (err) {
      state.submitting = false;
      state.error = parseApiError(err).message;
      render();
    }
  });

  // Share link copy
  document.getElementById('copy-link-btn')?.addEventListener('click', async () => {
    const shareUrl = buildShareUrl(state.code, window.location.origin, state.demo);
    try {
      await navigator.clipboard.writeText(shareUrl);
    } catch {
      const input = document.getElementById('share-url-input');
      input?.select();
      document.execCommand?.('copy');
    }
    state.copied = true;
    render();
    setTimeout(() => {
      state.copied = false;
      render();
    }, 1800);
  });

  // Vote screen
  document.getElementById('voter-name')?.addEventListener('input', (e) => {
    state.voterName = e.target.value;
  });

  document.getElementById('voter-name')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const check = validateVoterName(state.voterName);
    if (check.ok) {
      e.currentTarget.blur();
    }
  });

  document.querySelectorAll('[data-veto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.veto;
      if (state.draftVetoId === id) {
        state.draftVetoId = null;
      } else {
        state.draftVetoId = id;
        state.draftThumbs.delete(id);
      }
      state.confirmEmptyBallot = false;
      render();
    });
  });

  document.querySelectorAll('[data-thumb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.thumb;
      if (id === state.draftVetoId) return;
      if (state.draftThumbs.has(id)) {
        state.draftThumbs.delete(id);
      } else {
        state.draftThumbs.add(id);
      }
      state.confirmEmptyBallot = false;
      render();
    });
  });

  document.getElementById('vote-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.submitting) return;
    const nameCheck = validateVoterName(state.voterName);
    if (!nameCheck.ok) {
      state.error = nameCheck.message;
      render();
      return;
    }

    if (shouldConfirmEmptyBallot(state.draftVetoId, state.draftThumbs, state.confirmEmptyBallot)) {
      state.confirmEmptyBallot = true;
      state.error = '';
      render();
      return;
    }

    state.confirmEmptyBallot = false;
    state.error = '';
    state.submitting = true;
    render();

    try {
      const next = await api.submitVote({
        code: state.code,
        voterToken: state.voterToken,
        voterName: nameCheck.name,
        vetoedOptionId: state.draftVetoId,
        thumbedOptionIds: Array.from(state.draftThumbs),
      });
      // Re-fetch with hostToken when present so is_host is always server-verified.
      const verified = state.hostToken
        ? await api.getRoomState({
            code: state.code,
            voterToken: state.voterToken,
            hostToken: state.hostToken,
          })
        : next;
      state.submitting = false;
      applyRoomUpdate(verified);
    } catch (err) {
      state.submitting = false;
      state.error = parseApiError(err).message;
      render();
    }
  });

  // Host actions
  document.getElementById('reveal-btn')?.addEventListener('click', async () => {
    if (state.submitting) return;
    state.error = '';
    state.submitting = true;
    render();
    try {
      const next = await api.revealRoom({
        code: state.code,
        hostToken: state.hostToken,
      });
      state.submitting = false;
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.error = parseApiError(err).message;
      render();
    }
  });

  document.getElementById('spin-btn')?.addEventListener('click', async () => {
    if (state.spinning || state.submitting) return;
    state.error = '';
    state.spinning = true;
    stopPolling();

    try {
      const next = await api.spinTiebreak({
        code: state.code,
        hostToken: state.hostToken,
      });
      const tiedOptions = (state.room?.reveal?.results ?? []).filter((r) =>
        state.room?.reveal?.tied_option_ids?.includes(r.option_id),
      );
      const targetDeg = computeWheelRotation(tiedOptions, next.reveal.winner_option_id, wheelRotationDeg);
      wheelRotationDeg = targetDeg;

      const rotor = document.getElementById('wheel-rotor');
      const spinBtn = document.getElementById('spin-btn');
      if (spinBtn) {
        spinBtn.disabled = true;
        spinBtn.textContent = 'Spinning…';
      }
      if (rotor && !prefersReducedMotion) {
        requestAnimationFrame(() => {
          rotor.style.transform = `rotate(${targetDeg}deg)`;
        });
        setTimeout(() => {
          state.spinning = false;
          applyRoomUpdate(next);
          runDecodeReveal();
        }, 3950);
      } else {
        state.spinning = false;
        applyRoomUpdate(next);
      }
    } catch (err) {
      state.spinning = false;
      state.error = parseApiError(err).message;
      render();
      schedulePolling();
    }
  });

  document.getElementById('go-again-btn')?.addEventListener('click', async () => {
    if (state.submitting) return;
    state.error = '';
    state.submitting = true;
    render();
    try {
      const next = await api.resetRoom({
        code: state.code,
        hostToken: state.hostToken,
      });
      state.submitting = false;
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.error = parseApiError(err).message;
      render();
    }
  });
}

async function init() {
  const { code, hostTokenFromHash, demo } = getRoomParams(window.location);
  state.demo = demo;
  if (demo) {
    api = createMockApi();
  }

  if (!code) {
    state.screen = 'create';
    render();
    return;
  }

  state.code = code;
  if (hostTokenFromHash) {
    saveHostToken(code, hostTokenFromHash);
    stripHostHashFromUrl(window);
  }
  state.voterToken = getOrCreateVoterToken(code);
  state.hostToken = getHostToken(code);
  state.screen = 'loading';
  render();

  try {
    const roomState = await api.getRoomState({
      code,
      voterToken: state.voterToken,
      hostToken: state.hostToken,
    });
    applyRoomUpdate(roomState);
  } catch (err) {
    state.screen = 'error';
    state.error = parseApiError(err).message;
    render();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    schedulePolling();
  }
});

init();
