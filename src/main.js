import { createDefaultApi, isSupabaseConfigured } from './lib/api.js';
import {
  DEFAULT_LIMITS,
  DEFAULT_TITLE,
  MAX_OPTIONS,
  MAX_TITLE_LENGTH,
  MIN_OPTIONS,
  buildShareUrl,
  computeWheelRotation,
  escapeHtml,
  formatCountdown,
  formatShortDateTime,
  formatShortTime,
  formatVotedCountLabel,
  fromLocalDateTimeInputValue,
  getEffectiveLimits,
  getRoomParams,
  isDeadlinePassed,
  isFatalErrorCode,
  orderRevealResults,
  parseApiError,
  pickRoast,
  scrambleText,
  shouldConfirmEmptyBallot,
  shouldShowRosterRemovalNotice,
  toLocalDateTimeInputValue,
  validateDeadline,
  validateOptions,
  validateVoterName,
} from './lib/logic.js';
import { createMockApi } from './lib/mockApi.js';
import { generateQrCode } from './lib/qr.js';
import { THEME_PREFS, applyTheme, initTheme } from './lib/theme.js';
import {
  getHostToken,
  getOrCreateVoterToken,
  saveHostToken,
  stripHostHashFromUrl,
} from './lib/tokens.js';
import { renderRemoveConfirmModal, renderShareModal } from './components/shareModal.js';
import { renderSpinWheelSvg } from './components/wheel.js';

const POLL_INTERVAL_MS = 4000;
const appEl = document.getElementById('app');
const prefersReducedMotion =
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

let api = createDefaultApi();
let pollTimer = null;
let countdownTimer = null;
let animTimers = [];
let wheelRotationDeg = 0;
let roomEpoch = 0;
let pollSeq = 0;
let serverOffsetMs = 0;
let qrGenSeq = 0;

const state = {
  screen: 'create', // 'create' | 'loading' | 'room' | 'error' | 'crash'
  themePref: 'system',
  isOffline: typeof navigator !== 'undefined' ? !navigator.onLine : false,
  demo: false,

  // Create form
  createMode: 'list', // 'list' (Option A) | 'deck' (Option B)
  title: '',
  draftOptions: ['', '', ''],
  draftCreateDeadline: '',
  submitting: false,
  pendingAction: null, // 'create' | 'vote' | 'reveal' | 'spin' | 'reset' | 'deadline' | 'remove' | 'refresh'
  error: '',
  errorCode: null,
  infoNotice: '',
  copied: false,

  // Active room
  code: '',
  room: null,
  voterToken: null,
  hostToken: null,
  justCreated: false,
  consecutivePollFailures: 0,
  syncPaused: false,

  // Host controls
  draftHostDeadline: '',
  deadlineError: '',
  removeConfirmTarget: null, // { voter_ref, voter_name }

  // Share & QR modal
  shareModalOpen: false,
  qrDataUrl: '',
  qrSvg: '',
  qrForUrl: '',
  qrError: false,

  // Vote draft
  voterName: '',
  draftVetoId: null,
  draftThumbs: new Set(),
  confirmEmptyBallot: false,

  // Reveal stage state
  revealedKey: null,
  knockoutShown: 0,
  showOutcome: false,
  spinning: false,
  isFullscreen: false,
};

function getServerNowMs() {
  return Date.now() + serverOffsetMs;
}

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

function stopCountdown() {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function updateCountdownText() {
  const pill = document.getElementById('deadline-countdown-pill');
  if (!pill || !state.room?.voting_deadline_at) return;
  const cd = formatCountdown(state.room.voting_deadline_at, getServerNowMs());
  if (!cd) return;
  pill.textContent = cd.expired ? 'Deadline passed' : `⏱ ${cd.label}`;
  pill.classList.toggle('pill--warn', cd.expired);
  pill.classList.toggle('pill--teal', !cd.expired);
  if (cd.expired && !pill.dataset.notifiedExpired) {
    pill.dataset.notifiedExpired = '1';
    render();
  }
}

function scheduleCountdown() {
  stopCountdown();
  if (state.screen !== 'room' || state.room?.status !== 'voting' || !state.room?.voting_deadline_at) {
    return;
  }
  countdownTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    updateCountdownText();
  }, 1000);
}

async function runPollTick(force = false) {
  if (!state.code || !state.room) return;
  if (!force && (document.visibilityState === 'hidden' || state.submitting || state.spinning || state.isOffline)) {
    return;
  }
  const epochAtStart = roomEpoch;
  const seq = ++pollSeq;
  try {
    const next = await api.getRoomState({
      code: state.code,
      voterToken: state.voterToken,
      hostToken: state.hostToken,
    });
    if (epochAtStart !== roomEpoch || seq !== pollSeq) return;

    const recovered = state.syncPaused;
    state.consecutivePollFailures = 0;
    state.syncPaused = false;

    const prev = state.room;
    const rosterChanged = JSON.stringify(prev.host_roster ?? null) !== JSON.stringify(next.host_roster ?? null);
    const namesChanged = JSON.stringify(prev.submitted_names ?? []) !== JSON.stringify(next.submitted_names ?? []);
    const changed =
      recovered ||
      force ||
      next.status !== prev.status ||
      next.round_number !== prev.round_number ||
      next.voter_count !== prev.voter_count ||
      next.voting_deadline_at !== prev.voting_deadline_at ||
      next.expiry_enabled !== prev.expiry_enabled ||
      next.my_vote?.has_submitted !== prev.my_vote?.has_submitted ||
      next.reveal?.outcome !== prev.reveal?.outcome ||
      next.reveal?.winner_option_id !== prev.reveal?.winner_option_id ||
      namesChanged ||
      rosterChanged;

    if (changed) {
      applyRoomUpdate(next);
    } else if (next.server_now) {
      const parsed = Date.parse(next.server_now);
      if (Number.isFinite(parsed)) serverOffsetMs = parsed - Date.now();
    }
  } catch (err) {
    if (epochAtStart !== roomEpoch || seq !== pollSeq) return;
    const parsed = parseApiError(err);
    if (isFatalErrorCode(parsed.code)) {
      stopPolling();
      stopCountdown();
      state.screen = 'error';
      state.errorCode = parsed.code;
      state.error = parsed.message;
      render();
      return;
    }
    state.consecutivePollFailures += 1;
    if (state.consecutivePollFailures >= 2 && !state.syncPaused) {
      state.syncPaused = true;
      render();
    }
  }
}

function schedulePolling() {
  stopPolling();
  if (!state.code || !state.room || state.screen !== 'room') return;
  const shouldPoll =
    state.room.status === 'voting' ||
    (state.room.status === 'revealed' && state.room.reveal?.outcome === 'tie');
  if (!shouldPoll || state.spinning) return;

  pollTimer = setInterval(() => {
    runPollTick(false);
  }, POLL_INTERVAL_MS);
}

function applyRoomUpdate(nextRoom) {
  const prevRoom = state.room;
  const prevRound = prevRoom?.round_number;
  const prevCode = prevRoom?.code;

  if (nextRoom?.server_now) {
    const parsed = Date.parse(nextRoom.server_now);
    if (Number.isFinite(parsed)) serverOffsetMs = parsed - Date.now();
  }

  // Detect if host removed this voter's ballot in the same round.
  if (shouldShowRosterRemovalNotice(prevRoom, nextRoom)) {
    state.infoNotice = 'The host removed your ballot for this round. You can vote again.';
    state.draftVetoId = null;
    state.draftThumbs = new Set();
    state.confirmEmptyBallot = false;
  }

  state.room = nextRoom;

  // Reset draft vote cleanly when room changes or host starts a new round.
  if (prevCode !== nextRoom.code || (prevRound !== undefined && nextRoom.round_number !== prevRound)) {
    state.draftVetoId = null;
    state.draftThumbs = new Set();
    state.confirmEmptyBallot = false;
    state.revealedKey = null;
    state.knockoutShown = 0;
    state.showOutcome = false;
    state.error = '';
    state.errorCode = null;
    state.deadlineError = '';
    state.removeConfirmTarget = null;
    if (prevRound !== undefined && nextRoom.round_number !== prevRound) {
      state.infoNotice = `Round ${nextRoom.round_number} started! Everyone gets a fresh veto.`;
    }
    clearTimers();
  }

  // Keep host deadline input synced when room changes or deadline updates externally.
  if (nextRoom.is_host && prevRoom?.voting_deadline_at !== nextRoom.voting_deadline_at) {
    state.draftHostDeadline = nextRoom.voting_deadline_at
      ? toLocalDateTimeInputValue(nextRoom.voting_deadline_at)
      : '';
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
  scheduleCountdown();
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

async function ensureQrGenerated() {
  if (!state.code) return;
  const shareUrl = buildShareUrl(state.code, window.location.origin, state.demo);
  if (state.qrForUrl === shareUrl && (state.qrDataUrl || state.qrError)) return;

  const seq = ++qrGenSeq;
  state.qrDataUrl = '';
  state.qrSvg = '';
  state.qrError = false;
  state.qrForUrl = shareUrl;
  try {
    const { svg, dataUrl } = await generateQrCode(shareUrl);
    if (seq !== qrGenSeq) return;
    state.qrSvg = svg;
    state.qrDataUrl = dataUrl;
    state.qrError = false;
    if (state.shareModalOpen) render();
  } catch {
    if (seq !== qrGenSeq) return;
    state.qrError = true;
    if (state.shareModalOpen) render();
  }
}

function openShareModal() {
  if (!state.code) return;
  state.shareModalOpen = true;
  ensureQrGenerated();
  render();
  document.getElementById('share-modal-close')?.focus();
}

function closeShareModal() {
  if (!state.shareModalOpen) return;
  state.shareModalOpen = false;
  render();
}

async function copyShareLink() {
  const shareUrl = buildShareUrl(state.code, window.location.origin, state.demo);
  try {
    await navigator.clipboard.writeText(shareUrl);
  } catch {
    const input =
      document.getElementById('share-modal-url') || document.getElementById('share-url-input');
    if (input) {
      input.select();
      document.execCommand?.('copy');
    } else {
      const ta = document.createElement('textarea');
      ta.value = shareUrl;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand?.('copy');
      document.body.removeChild(ta);
    }
  }
  state.copied = true;
  render();
  setTimeout(() => {
    state.copied = false;
    if (state.code) render();
  }, 1800);
}

function downloadQrSvg() {
  if (!state.qrSvg || !state.code) return;
  const blob = new Blob([state.qrSvg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `veto-${state.code}-qr.svg`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function toggleFullscreen() {
  if (!document.fullscreenEnabled) return;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    // Graceful fallback to CSS full-viewport reveal stage.
  }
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

function renderSpinner(action) {
  if (!state.submitting || state.pendingAction !== action) return '';
  return `<span class="btn-spinner" aria-hidden="true"></span>`;
}

function renderThemeSwitch() {
  const items = [
    { id: 'light', icon: '☀', label: 'Light' },
    { id: 'dark', icon: '☾', label: 'Dark' },
    { id: 'system', icon: '◐', label: 'System' },
  ];
  return `
    <div class="theme-switch" role="radiogroup" aria-label="Color theme">
      ${items
        .map(
          (item) => `
          <button
            type="button"
            class="theme-btn"
            role="radio"
            aria-checked="${state.themePref === item.id}"
            aria-label="${item.label} theme"
            data-theme-choice="${item.id}"
            tabindex="${state.themePref === item.id ? '0' : '-1'}"
          >
            <span aria-hidden="true">${item.icon}</span>
            <span class="theme-btn__label">${item.label}</span>
          </button>
        `,
        )
        .join('')}
    </div>
  `;
}

function renderTopbar(badgeHtml = '', options = {}) {
  const showShare = Boolean(options.showShare && state.code);
  const showFullscreen = Boolean(
    options.showFullscreen && typeof document !== 'undefined' && document.fullscreenEnabled,
  );
  return `
    <header class="topbar">
      <a href="/" class="brand" id="nav-home" aria-label="Veto home">
        <span class="brand-mark" aria-hidden="true">V</span>
        <span class="brand-word">VETO</span>
      </a>
      <div class="topbar__actions">
        ${badgeHtml}
        ${
          showShare
            ? `<button type="button" class="btn btn--teal btn--sm" id="open-share-btn" aria-label="Share room link and QR code">Share</button>`
            : ''
        }
        ${
          showFullscreen
            ? `<button type="button" class="btn btn--sm" id="fullscreen-btn" aria-pressed="${state.isFullscreen}">
                ${state.isFullscreen ? 'Exit full screen' : 'Full screen'}
              </button>`
            : ''
        }
        ${renderThemeSwitch()}
      </div>
    </header>
  `;
}

function renderSystemBanners() {
  const parts = [];
  if (state.isOffline) {
    parts.push(
      `<div class="banner banner--offline" role="alert">
        <span>You're offline. Actions are paused until your connection returns.</span>
      </div>`,
    );
  }
  if (state.demo) {
    parts.push(
      `<div class="banner banner--demo" role="status">Demo mode (local memory only — not saved to Supabase).</div>`,
    );
  }
  if (state.syncPaused && !state.isOffline) {
    parts.push(
      `<div class="banner banner--info" role="status">
        <span>Sync paused — retrying…</span>
        <button type="button" class="btn btn--sm" id="manual-refresh-btn">Retry</button>
      </div>`,
    );
  }
  if (state.infoNotice) {
    parts.push(
      `<div class="banner banner--info" role="status">
        <span>${escapeHtml(state.infoNotice)}</span>
        <button type="button" class="btn btn--icon" id="dismiss-info-btn" aria-label="Dismiss notice">×</button>
      </div>`,
    );
  }
  return parts.join('');
}

function renderErrorBanner() {
  if (!state.error) return '';
  return `<div class="banner banner--error" role="alert">${escapeHtml(state.error)}</div>`;
}

function renderExpiryBadge(room) {
  if (room?.expiry_enabled && room?.expires_at) {
    return `<span class="pill pill--muted">Expires ${escapeHtml(formatShortDateTime(room.expires_at))}</span>`;
  }
  return `<span class="pill pill--muted">Auto-expiry: OFF</span>`;
}

function renderCreateScreen() {
  const limits = DEFAULT_LIMITS;
  const filledCount = state.draftOptions.filter((o) => o.trim().length > 0).length;
  const canSubmit =
    filledCount >= limits.min_options &&
    filledCount <= limits.max_options &&
    !state.submitting &&
    !state.isOffline;
  const canAdd = state.draftOptions.length < limits.max_options;
  const canRemove = state.draftOptions.length > limits.min_options;
  const missingConfig = !state.demo && !isSupabaseConfigured();

  const minDt = toLocalDateTimeInputValue(Date.now() + 5 * 60 * 1000);
  const maxDt = toLocalDateTimeInputValue(Date.now() + limits.max_deadline_hours * 60 * 60 * 1000);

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
                      : `<span class="char-count">${val.length}/${limits.max_option_length}</span>`
                  }
                </div>
                <input
                  type="text"
                  class="deck-card__input"
                  data-option="${idx}"
                  maxlength="${limits.max_option_length}"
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
                  maxlength="${limits.max_option_length}"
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
    ${renderTopbar(`<span class="pill pill--gold" id="create-count-pill">${filledCount} of ${limits.max_options} options</span>`)}
    ${renderSystemBanners()}
    ${
      missingConfig
        ? `<div class="banner banner--error" role="alert">
            <span>Supabase isn't configured yet on this build. <a href="/?demo=1">Try local demo mode →</a></span>
          </div>`
        : ''
    }

    <div class="workspace">
      <div class="workspace__main">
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
            <div class="row">
              <label class="label" for="room-title">What are we deciding? (optional)</label>
              <span class="char-count" id="title-char-count">${state.title.length}/${MAX_TITLE_LENGTH}</span>
            </div>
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
              <span class="muted-sm">Unique picks only · ${limits.max_option_length} chars max</span>
            </div>
            ${optionInputs}
          </div>

          <button type="button" class="btn btn--ghost" id="add-option" ${canAdd ? '' : 'disabled'}>
            ${canAdd ? '+ Add another' : `Max ${MAX_OPTIONS} options reached`}
          </button>

          <div class="field">
            <div class="row row--wrap">
              <label class="label" for="create-deadline">Voting deadline (optional)</label>
              <span class="muted-sm">Up to 7 days ahead</span>
            </div>
            <input
              id="create-deadline"
              class="input"
              type="datetime-local"
              min="${minDt}"
              max="${maxDt}"
              value="${escapeHtml(state.draftCreateDeadline)}"
            />
          </div>

          ${renderErrorBanner()}

          <div class="sticky-cta">
            <button type="submit" class="btn btn--primary" id="create-submit" ${canSubmit ? '' : 'disabled'}>
              ${renderSpinner('create')}
              ${state.submitting && state.pendingAction === 'create' ? 'Creating link…' : 'Create veto → get link'}
            </button>
            <p class="muted-sm center" id="create-helper">${
              filledCount < MIN_OPTIONS
                ? `Need ${MIN_OPTIONS - filledCount} more to start`
                : 'No accounts. No app download. Picks stay secret until reveal.'
            }</p>
          </div>
        </form>
      </div>

      <aside class="workspace__side" aria-label="How Veto works and room limits">
        <section class="card card--elevated">
          <div class="row">
            <span class="eyebrow">Room rules &amp; limits</span>
            <span class="pill pill--muted">Auto-expiry: OFF</span>
          </div>
          <div class="limits-list">
            <div class="limit-stat">
              <span class="limit-stat__val">${MIN_OPTIONS}–${MAX_OPTIONS}</span>
              <span class="limit-stat__key">Options / room</span>
            </div>
            <div class="limit-stat">
              <span class="limit-stat__val">${limits.max_voters_per_round}</span>
              <span class="limit-stat__key">Voters / round</span>
            </div>
            <div class="limit-stat">
              <span class="limit-stat__val">1</span>
              <span class="limit-stat__key">Secret veto each</span>
            </div>
            <div class="limit-stat">
              <span class="limit-stat__val">7 days</span>
              <span class="limit-stat__key">Max deadline</span>
            </div>
          </div>
          <p class="muted-sm">
            Share links never include your host token. Picks stay hidden until the host taps Reveal. Rooms don't auto-expire right now.
          </p>
        </section>
      </aside>
    </div>

    <p class="footer-note">Built for indecisive group chats · Veto</p>
  `;
}

function renderShareCard() {
  const shareUrl = buildShareUrl(state.code, window.location.origin, state.demo);
  return `
    <section class="card card--teal" aria-label="Share link">
      <div class="row row--wrap">
        <span class="eyebrow">Host link ready</span>
        <span class="pill pill--teal">Round ${state.room.round_number}</span>
      </div>
      <div class="share-box">
        <input type="text" class="input" id="share-url-input" readonly value="${escapeHtml(shareUrl)}" aria-label="Shareable room link" />
        <button type="button" class="btn btn--teal btn--sm" id="copy-link-btn">
          ${state.copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <button type="button" class="btn btn--sm" id="card-open-qr-btn">Show QR code &amp; share</button>
      <p class="muted-sm">No login needed. Host controls stay only on this device.</p>
    </section>
  `;
}

function renderHostControls(room, limits) {
  if (!room.is_host) {
    return `
      <section class="card card--elevated">
        <div class="row row--wrap">
          <span class="eyebrow">Waiting room</span>
          ${renderExpiryBadge(room)}
        </div>
        <p class="muted-sm">Waiting for the host to hit <strong>Reveal</strong>…</p>
      </section>
    `;
  }

  const canReveal = room.voter_count >= 1 && !state.submitting && !state.isOffline;
  const minDt = toLocalDateTimeInputValue(getServerNowMs() + 60 * 1000);
  const maxDt = toLocalDateTimeInputValue(getServerNowMs() + limits.max_deadline_hours * 60 * 60 * 1000);
  const roster = Array.isArray(room.host_roster) ? room.host_roster : [];

  const rosterHtml =
    roster.length === 0
      ? `<p class="muted-sm">No ballots yet — friends appear here by name only.</p>`
      : `<div class="roster-list">
          ${roster
            .map(
              (entry) => `
              <div class="roster-row">
                <div class="roster-meta">
                  <span class="roster-name">${escapeHtml(entry.voter_name)}</span>
                  <span class="muted-sm">${escapeHtml(formatShortTime(entry.submitted_at) || 'Voted')}</span>
                </div>
                <button
                  type="button"
                  class="btn btn--sm"
                  data-remove-voter="${escapeHtml(entry.voter_ref)}"
                  data-remove-name="${escapeHtml(entry.voter_name)}"
                  ${state.submitting || state.isOffline ? 'disabled' : ''}
                >Remove</button>
              </div>
            `,
            )
            .join('')}
        </div>`;

  return `
    <section class="card" aria-label="Host controls">
      <div class="row row--wrap">
        <span class="eyebrow">Host controls</span>
        ${renderExpiryBadge(room)}
      </div>

      <button type="button" class="btn btn--gold" id="reveal-btn" ${canReveal ? '' : 'disabled'}>
        ${renderSpinner('reveal')}
        ${state.submitting && state.pendingAction === 'reveal' ? 'Revealing…' : 'Reveal'}
      </button>
      <p class="muted-sm center">
        ${
          room.voter_count === 0
            ? 'Waiting for at least 1 vote before revealing.'
            : 'Revealing locks voting and knocks out vetoed picks one by one.'
        }
      </p>

      <div class="field deadline-controls">
        <label class="label" for="host-deadline-input">Voting deadline (optional)</label>
        <input
          id="host-deadline-input"
          class="input"
          type="datetime-local"
          min="${minDt}"
          max="${maxDt}"
          value="${escapeHtml(state.draftHostDeadline)}"
        />
        ${
          state.deadlineError
            ? `<p class="muted-sm" style="color: var(--color-roast);" role="alert">${escapeHtml(state.deadlineError)}</p>`
            : ''
        }
        <div class="deadline-actions">
          <button type="button" class="btn btn--teal btn--sm" id="set-deadline-btn" ${state.submitting || state.isOffline ? 'disabled' : ''}>
            ${renderSpinner('deadline')}
            Save deadline
          </button>
          <button type="button" class="btn btn--ghost btn--sm" id="clear-deadline-btn" ${!room.voting_deadline_at || state.submitting || state.isOffline ? 'disabled' : ''}>
            Clear
          </button>
        </div>
        <p class="muted-sm">Deadline stops new votes — it never auto-reveals picks.</p>
      </div>

      <div class="field">
        <div class="row">
          <span class="label">Voter roster (picks stay hidden)</span>
          <span class="muted-sm">${roster.length}/${limits.max_voters_per_round}</span>
        </div>
        ${rosterHtml}
      </div>
    </section>
  `;
}

function renderVoteScreen() {
  const { room } = state;
  const limits = getEffectiveLimits(room);
  const submitted = room.my_vote?.has_submitted === true;
  const hasDraftVeto = Boolean(state.draftVetoId);
  const deadlinePassed = isDeadlinePassed(room, getServerNowMs());
  const countdown = room.voting_deadline_at
    ? formatCountdown(room.voting_deadline_at, getServerNowMs())
    : null;
  const roomFull = room.voter_count >= limits.max_voters_per_round;
  const votingBlocked = deadlinePassed || (roomFull && !submitted);

  const badge = submitted
    ? `<span class="pill pill--success">Veto used</span>`
    : `<span class="pill pill--accent">${hasDraftVeto ? 'Vetoes left: 0' : 'Vetoes left: 1'}</span>`;

  const votersHtml =
    room.voter_count === 0
      ? `<p class="muted-sm">Nobody has locked in yet. Go first!</p>`
      : `<div class="voter-chips">${room.submitted_names
          .map((n) => `<span class="pill">✓ ${escapeHtml(n)}</span>`)
          .join('')}</div>`;

  const liveCountLabel = formatVotedCountLabel(room.voter_count, limits);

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
        ${
          deadlinePassed
            ? `<div class="banner banner--error" role="status">Voting closed when the deadline passed. Waiting for the host to reveal!</div>`
            : roomFull
              ? `<div class="banner banner--error" role="status">This room is full (${limits.max_voters_per_round}/${limits.max_voters_per_round} votes).</div>`
              : ''
        }

        <div class="field">
          <div class="row">
            <label class="label" for="voter-name">What should we call you?</label>
            <span class="char-count" id="voter-name-count">${state.voterName.length}/${limits.max_name_length}</span>
          </div>
          <input
            id="voter-name"
            class="input"
            type="text"
            enterkeyhint="done"
            maxlength="${limits.max_name_length}"
            placeholder="e.g. Sam"
            value="${escapeHtml(state.voterName)}"
            ${votingBlocked ? 'disabled' : ''}
            required
          />
        </div>

        <div class="row row--wrap">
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
                      ${isVeto || votingBlocked ? 'disabled' : ''}
                    >👍</button>
                    <button
                      type="button"
                      class="chip-btn chip-btn--veto"
                      data-veto="${escapeHtml(opt.id)}"
                      aria-pressed="${isVeto}"
                      aria-label="Veto ${escapeHtml(opt.label)}"
                      ${votingBlocked ? 'disabled' : ''}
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

        <div class="sticky-cta">
          <button
            type="submit"
            class="btn btn--primary"
            id="submit-vote-btn"
            ${state.submitting || votingBlocked || state.isOffline ? 'disabled' : ''}
          >
            ${renderSpinner('vote')}
            ${
              state.submitting && state.pendingAction === 'vote'
                ? 'Saving your pick…'
                : state.confirmEmptyBallot
                  ? 'Pass with no picks'
                  : 'Lock in my picks'
            }
          </button>
          <p class="muted-sm center">One veto max per round. You can't thumbs-up what you veto.</p>
        </div>
      </form>
    `;

  return `
    ${renderTopbar(badge, { showShare: true })}
    ${renderSystemBanners()}

    <div class="workspace">
      <div class="workspace__main">
        <section class="stack-sm">
          <div class="row row--wrap">
            <p class="eyebrow">Round ${room.round_number}</p>
            ${
              countdown
                ? `<span class="pill ${countdown.expired ? 'pill--warn' : 'pill--teal'}" id="deadline-countdown-pill" data-notified-expired="${countdown.expired ? '1' : ''}">
                    ${countdown.expired ? 'Deadline passed' : `⏱ ${escapeHtml(countdown.label)}`}
                  </span>`
                : ''
            }
          </div>
          <h1 class="display display--lg">${escapeHtml(room.title || DEFAULT_TITLE)}</h1>
        </section>

        ${myReceiptHtml}
        ${votingFormHtml}
        ${submitted ? renderErrorBanner() : ''}
      </div>

      <aside class="workspace__side" aria-label="Room status and controls">
        <section class="card card--secret" role="status">
          <div class="row row--wrap">
            <span>🔒 <strong>Picks stay secret until reveal</strong></span>
            <span class="pill" aria-live="polite">
              <span class="live-dot" aria-hidden="true"></span>
              ${escapeHtml(liveCountLabel)}
            </span>
          </div>
          ${votersHtml}
          <div class="row">
            <span class="muted-sm">Updates every 4s</span>
            <button type="button" class="btn btn--ghost btn--sm" id="manual-refresh-btn" ${state.isOffline ? 'disabled' : ''}>
              ${state.pendingAction === 'refresh' ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </section>

        ${room.is_host ? renderShareCard() : ''}
        ${renderHostControls(room, limits)}
      </aside>
    </div>

    ${renderShareModal({
      open: state.shareModalOpen,
      code: state.code,
      shareUrl: buildShareUrl(state.code, window.location.origin, state.demo),
      copied: state.copied,
      qrDataUrl: state.qrDataUrl,
      qrError: state.qrError,
      canNativeShare: typeof navigator !== 'undefined' && typeof navigator.share === 'function',
    })}
    ${renderRemoveConfirmModal({ target: state.removeConfirmTarget })}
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

  return `<div class="results-grid">${vetoedHtml}${state.showOutcome ? survivorsHtml : ''}</div>`;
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
    <div class="reveal-stage reveal-stage--winner">
      <div class="stage-inner">
        ${renderTopbar(
          `<span class="pill pill--gold">${state.showOutcome ? 'Winner' : `Step ${state.knockoutShown} of ${totalVetoed}`}</span>`,
          { showShare: true, showFullscreen: true },
        )}
        ${renderSystemBanners()}

        <section class="stack-sm center">
          <p class="eyebrow">${escapeHtml(room.title || DEFAULT_TITLE)} · Round ${room.round_number}</p>
          <h1 class="display display--lg">${state.showOutcome ? 'Reveal time!' : 'Knockouts happen one by one'}</h1>
        </section>

        ${
          state.showOutcome && winner
            ? `
              <section class="winner-hero" aria-live="assertive">
                <span class="pill pill--accent">${reveal.tie_spin_used ? 'The wheel says:' : 'WINNER:'}</span>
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
              <div class="reveal-actions">
                ${
                  room.is_host
                    ? `<button type="button" class="btn btn--primary" id="go-again-btn" ${state.submitting || state.isOffline ? 'disabled' : ''}>
                        ${renderSpinner('reset')}
                        ${state.submitting && state.pendingAction === 'reset' ? 'Resetting…' : 'Play again'}
                      </button>`
                    : ''
                }
                <button type="button" class="btn btn--ghost" id="new-list-btn">Make a new Veto</button>
              </div>
            `
            : ''
        }
      </div>
    </div>

    ${renderShareModal({
      open: state.shareModalOpen,
      code: state.code,
      shareUrl: buildShareUrl(state.code, window.location.origin, state.demo),
      copied: state.copied,
      qrDataUrl: state.qrDataUrl,
      qrError: state.qrError,
      canNativeShare: typeof navigator !== 'undefined' && typeof navigator.share === 'function',
    })}
  `;
}

function renderTieScreen() {
  const { room } = state;
  const { reveal } = room;
  const tiedOptions = reveal.results.filter((r) => reveal.tied_option_ids.includes(r.option_id));

  return `
    <div class="reveal-stage reveal-stage--tie">
      <div class="stage-inner">
        ${renderTopbar(`<span class="pill pill--gold">Deadlock!</span>`, { showShare: true, showFullscreen: true })}
        ${renderSystemBanners()}

        <section class="stack-sm center">
          <p class="eyebrow">${escapeHtml(room.title || DEFAULT_TITLE)} · Round ${room.round_number}</p>
          <h1 class="display display--xl">It's a tie!</h1>
          <p class="lede">Spin for it — ${tiedOptions.length} options tied at ${tiedOptions[0]?.thumbs_count ?? 0} thumbs up.</p>
        </section>

        <section class="card" style="max-width: 520px; width: 100%; margin: 0 auto;">
          ${renderSpinWheelSvg(tiedOptions)}
          ${renderErrorBanner()}
          ${
            room.is_host
              ? `<button type="button" class="btn btn--gold" id="spin-btn" ${state.spinning || state.submitting || state.isOffline ? 'disabled' : ''}>
                  ${renderSpinner('spin')}
                  ${state.spinning ? 'Spinning…' : 'SPIN'}
                </button>`
              : `<p class="muted-sm center">Waiting for the host to spin the wheel…</p>`
          }
        </section>

        <section class="stack-sm">
          <p class="eyebrow">Full breakdown</p>
          ${renderResultsBreakdown(reveal.results, null)}
        </section>

        <div class="reveal-actions">
          ${
            room.is_host
              ? `<button type="button" class="btn btn--ghost" id="go-again-btn">Skip &amp; go again</button>`
              : `<button type="button" class="btn btn--ghost" id="new-list-btn">Make a new Veto</button>`
          }
        </div>
      </div>
    </div>

    ${renderShareModal({
      open: state.shareModalOpen,
      code: state.code,
      shareUrl: buildShareUrl(state.code, window.location.origin, state.demo),
      copied: state.copied,
      qrDataUrl: state.qrDataUrl,
      qrError: state.qrError,
      canNativeShare: typeof navigator !== 'undefined' && typeof navigator.share === 'function',
    })}
  `;
}

function renderRoastScreen() {
  const { room } = state;
  const { reveal } = room;
  const roast = reveal.roast_line || pickRoast(`${room.code}:${room.round_number}`);

  return `
    <div class="reveal-stage reveal-stage--roast">
      <div class="stage-inner">
        ${renderTopbar(`<span class="pill pill--roast">All vetoed</span>`, { showShare: true, showFullscreen: true })}
        ${renderSystemBanners()}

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

        <div class="reveal-actions">
          ${
            room.is_host
              ? `<button type="button" class="btn btn--primary" id="go-again-btn" ${state.submitting || state.isOffline ? 'disabled' : ''}>
                  ${renderSpinner('reset')}
                  ${state.submitting && state.pendingAction === 'reset' ? 'Resetting round…' : 'Go again — new round'}
                </button>`
              : `<p class="muted-sm center">Waiting for the host to run another round…</p>`
          }
          <button type="button" class="btn btn--ghost" id="new-list-btn">Start a fresh list</button>
        </div>
      </div>
    </div>

    ${renderShareModal({
      open: state.shareModalOpen,
      code: state.code,
      shareUrl: buildShareUrl(state.code, window.location.origin, state.demo),
      copied: state.copied,
      qrDataUrl: state.qrDataUrl,
      qrError: state.qrError,
      canNativeShare: typeof navigator !== 'undefined' && typeof navigator.share === 'function',
    })}
  `;
}

function renderLoadingScreen(label = 'Loading room…') {
  return `
    ${renderTopbar('')}
    ${renderSystemBanners()}
    <div class="skeleton-stack" aria-busy="true" aria-label="${escapeHtml(label)}">
      <div class="skeleton skeleton--title"></div>
      <div class="skeleton skeleton--card"></div>
      <div class="skeleton skeleton--tall"></div>
      <div class="skeleton skeleton--card"></div>
    </div>
    <p class="muted-sm center">${escapeHtml(label)}</p>
  `;
}

function renderFatalErrorScreen() {
  const heading =
    state.errorCode === 'ROOM_EXPIRED'
      ? 'This room has expired.'
      : state.errorCode === 'ROOM_NOT_FOUND'
        ? "Couldn't find that room."
        : state.errorCode === 'CONFIG_MISSING'
          ? 'Not connected yet.'
          : "Well, that's awkward.";

  const canRetry = state.errorCode === 'NETWORK_ERROR' && Boolean(state.code);

  return `
    ${renderTopbar('')}
    ${renderSystemBanners()}
    <section class="card" style="max-width: 520px; width: 100%; margin: 24px auto;">
      <h1 class="display display--lg">${escapeHtml(heading)}</h1>
      <p class="lede">${escapeHtml(state.error || 'Could not load this room.')}</p>
      <div class="reveal-actions">
        ${canRetry ? `<button type="button" class="btn btn--teal" id="retry-load-btn">Retry</button>` : ''}
        <button type="button" class="btn btn--primary" id="new-list-btn">
          ${state.errorCode === 'ROOM_EXPIRED' ? 'Start a new list' : 'Create a new Veto'}
        </button>
      </div>
    </section>
  `;
}

function renderCrashScreen() {
  return `
    ${renderTopbar('')}
    <section class="card" style="max-width: 520px; width: 100%; margin: 24px auto;">
      <h1 class="display display--lg">Something hiccuped</h1>
      <p class="lede">An unexpected error happened in the browser. Reload to pick right back up.</p>
      <button type="button" class="btn btn--primary" id="reload-page-btn">Reload</button>
    </section>
  `;
}

function render() {
  let html = '';
  if (state.screen === 'crash') {
    html = renderCrashScreen();
  } else if (state.screen === 'create') {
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
  roomEpoch += 1;
  stopPolling();
  stopCountdown();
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
  state.errorCode = null;
  state.infoNotice = '';
  state.deadlineError = '';
  state.removeConfirmTarget = null;
  state.shareModalOpen = false;
  state.consecutivePollFailures = 0;
  state.syncPaused = false;
  state.justCreated = false;
  const url = state.demo ? '/?demo=1' : '/';
  window.history.pushState(null, '', url);
  render();
}

function bindThemeEvents() {
  const buttons = Array.from(document.querySelectorAll('[data-theme-choice]'));
  buttons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const nextPref = btn.dataset.themeChoice;
      const applied = applyTheme(nextPref);
      state.themePref = applied.pref;
      render();
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const nextIdx = (idx + dir + THEME_PREFS.length) % THEME_PREFS.length;
      const nextPref = THEME_PREFS[nextIdx];
      const applied = applyTheme(nextPref);
      state.themePref = applied.pref;
      render();
      document.querySelector(`[data-theme-choice="${nextPref}"]`)?.focus();
    });
  });
}

function bindEvents() {
  bindThemeEvents();

  document.getElementById('nav-home')?.addEventListener('click', (e) => {
    e.preventDefault();
    goHome();
  });

  document.getElementById('new-list-btn')?.addEventListener('click', goHome);
  document.getElementById('reload-page-btn')?.addEventListener('click', () => {
    window.location.reload();
  });
  document.getElementById('retry-load-btn')?.addEventListener('click', () => {
    loadRoom(state.code);
  });
  document.getElementById('dismiss-info-btn')?.addEventListener('click', () => {
    state.infoNotice = '';
    render();
  });

  document.getElementById('manual-refresh-btn')?.addEventListener('click', async () => {
    state.pendingAction = 'refresh';
    render();
    await runPollTick(true);
    state.pendingAction = null;
    render();
  });

  // Fullscreen toggle
  document.getElementById('fullscreen-btn')?.addEventListener('click', toggleFullscreen);

  // Share modal open/close/actions
  document.getElementById('open-share-btn')?.addEventListener('click', openShareModal);
  document.getElementById('card-open-qr-btn')?.addEventListener('click', openShareModal);
  document.getElementById('share-modal-close')?.addEventListener('click', closeShareModal);
  document.getElementById('share-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target?.id === 'share-modal-backdrop') closeShareModal();
  });
  document.getElementById('copy-link-btn')?.addEventListener('click', copyShareLink);
  document.getElementById('modal-copy-link-btn')?.addEventListener('click', copyShareLink);
  document.getElementById('download-qr-btn')?.addEventListener('click', downloadQrSvg);
  document.getElementById('native-share-btn')?.addEventListener('click', async () => {
    const shareUrl = buildShareUrl(state.code, window.location.origin, state.demo);
    try {
      await navigator.share({
        title: state.room?.title || 'Veto',
        text: `Cast your secret veto on "${state.room?.title || DEFAULT_TITLE}"`,
        url: shareUrl,
      });
    } catch (err) {
      if (err?.name !== 'AbortError') {
        await copyShareLink();
      }
    }
  });

  // Remove voter confirmation modal
  document.getElementById('remove-cancel-btn')?.addEventListener('click', () => {
    state.removeConfirmTarget = null;
    render();
  });
  document.getElementById('remove-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target?.id === 'remove-modal-backdrop') {
      state.removeConfirmTarget = null;
      render();
    }
  });
  document.getElementById('remove-confirm-btn')?.addEventListener('click', async () => {
    const target = state.removeConfirmTarget;
    if (!target || state.submitting) return;
    state.removeConfirmTarget = null;
    state.error = '';
    state.submitting = true;
    state.pendingAction = 'remove';
    render();
    try {
      const next = await api.removeVoter({
        code: state.code,
        hostToken: state.hostToken,
        voterRef: target.voter_ref,
      });
      state.submitting = false;
      state.pendingAction = null;
      state.infoNotice = `Removed ${target.voter_name}'s ballot.`;
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.error = parseApiError(err).message;
      render();
    }
  });

  // Create screen
  document.getElementById('mode-list')?.addEventListener('click', () => {
    state.createMode = 'list';
    render();
  });
  document.getElementById('mode-deck')?.addEventListener('click', () => {
    state.createMode = 'deck';
    render();
  });

  document.getElementById('room-title')?.addEventListener('input', (e) => {
    state.title = e.target.value;
    const counter = document.getElementById('title-char-count');
    if (counter) counter.textContent = `${state.title.length}/${MAX_TITLE_LENGTH}`;
  });

  document.getElementById('create-deadline')?.addEventListener('input', (e) => {
    state.draftCreateDeadline = e.target.value;
  });

  document.querySelectorAll('[data-option]').forEach((input) => {
    input.addEventListener('input', (e) => {
      const idx = Number(e.target.dataset.option);
      state.draftOptions[idx] = e.target.value;
      const filled = state.draftOptions.filter((o) => o.trim().length > 0).length;
      const submitBtn = document.getElementById('create-submit');
      if (submitBtn) {
        submitBtn.disabled =
          !(filled >= MIN_OPTIONS && filled <= MAX_OPTIONS) || state.submitting || state.isOffline;
      }
      const pill = document.getElementById('create-count-pill');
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
    if (state.submitting || state.isOffline) return;
    const check = validateOptions(state.draftOptions);
    if (!check.ok) {
      state.error = check.message;
      render();
      return;
    }

    const deadlineIso = state.draftCreateDeadline
      ? fromLocalDateTimeInputValue(state.draftCreateDeadline)
      : null;
    if (deadlineIso === '') {
      state.error = 'Pick a valid future deadline within the next 7 days.';
      render();
      return;
    }
    const deadlineCheck = validateDeadline(deadlineIso, Date.now(), DEFAULT_LIMITS.max_deadline_hours);
    if (!deadlineCheck.ok) {
      state.error = deadlineCheck.message;
      render();
      return;
    }

    state.error = '';
    state.submitting = true;
    state.pendingAction = 'create';
    render();

    try {
      const created = await api.createRoom({
        title: state.title.trim() || DEFAULT_TITLE,
        options: check.options,
        deadlineAt: deadlineCheck.iso,
      });
      roomEpoch += 1;
      state.code = created.code;
      state.hostToken = created.host_token;
      state.voterToken = getOrCreateVoterToken(created.code);
      saveHostToken(created.code, created.host_token);
      state.justCreated = true;
      state.draftCreateDeadline = '';

      const shareUrl = buildShareUrl(created.code, window.location.origin, state.demo);
      window.history.pushState(null, '', shareUrl);

      const roomState = await api.getRoomState({
        code: created.code,
        voterToken: state.voterToken,
        hostToken: state.hostToken,
      });
      state.submitting = false;
      state.pendingAction = null;
      applyRoomUpdate(roomState);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.error = parseApiError(err).message;
      render();
    }
  });

  // Vote screen
  document.getElementById('voter-name')?.addEventListener('input', (e) => {
    state.voterName = e.target.value;
    const limits = getEffectiveLimits(state.room);
    const counter = document.getElementById('voter-name-count');
    if (counter) counter.textContent = `${state.voterName.length}/${limits.max_name_length}`;
  });

  document.getElementById('voter-name')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const check = validateVoterName(state.voterName);
    if (check.ok) e.currentTarget.blur();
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
    if (state.submitting || state.isOffline) return;
    const limits = getEffectiveLimits(state.room);
    const nameCheck = validateVoterName(state.voterName, limits.max_name_length);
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
    state.infoNotice = '';
    state.submitting = true;
    state.pendingAction = 'vote';
    render();

    try {
      const next = await api.submitVote({
        code: state.code,
        voterToken: state.voterToken,
        voterName: nameCheck.name,
        vetoedOptionId: state.draftVetoId,
        thumbedOptionIds: Array.from(state.draftThumbs),
      });
      // Re-fetch with hostToken when present so is_host & host_roster stay server-verified.
      const verified = state.hostToken
        ? await api.getRoomState({
            code: state.code,
            voterToken: state.voterToken,
            hostToken: state.hostToken,
          })
        : next;
      state.submitting = false;
      state.pendingAction = null;
      applyRoomUpdate(verified);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.error = parseApiError(err).message;
      render();
    }
  });

  // Host controls
  document.getElementById('host-deadline-input')?.addEventListener('input', (e) => {
    state.draftHostDeadline = e.target.value;
    state.deadlineError = '';
  });

  document.getElementById('set-deadline-btn')?.addEventListener('click', async () => {
    if (state.submitting || state.isOffline) return;
    const limits = getEffectiveLimits(state.room);
    const iso = state.draftHostDeadline ? fromLocalDateTimeInputValue(state.draftHostDeadline) : null;
    if (iso === '' || !iso) {
      state.deadlineError = 'Pick a future date and time (or click Clear).';
      render();
      return;
    }
    const check = validateDeadline(iso, getServerNowMs(), limits.max_deadline_hours);
    if (!check.ok) {
      state.deadlineError = check.message;
      render();
      return;
    }
    state.deadlineError = '';
    state.submitting = true;
    state.pendingAction = 'deadline';
    render();
    try {
      const next = await api.setRoomDeadline({
        code: state.code,
        hostToken: state.hostToken,
        deadlineAt: check.iso,
      });
      state.submitting = false;
      state.pendingAction = null;
      state.infoNotice = 'Voting deadline updated.';
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.deadlineError = parseApiError(err).message;
      render();
    }
  });

  document.getElementById('clear-deadline-btn')?.addEventListener('click', async () => {
    if (state.submitting || state.isOffline) return;
    state.deadlineError = '';
    state.submitting = true;
    state.pendingAction = 'deadline';
    render();
    try {
      const next = await api.setRoomDeadline({
        code: state.code,
        hostToken: state.hostToken,
        deadlineAt: null,
      });
      state.submitting = false;
      state.pendingAction = null;
      state.draftHostDeadline = '';
      state.infoNotice = 'Voting deadline cleared.';
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.deadlineError = parseApiError(err).message;
      render();
    }
  });

  document.querySelectorAll('[data-remove-voter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.removeConfirmTarget = {
        voter_ref: btn.dataset.removeVoter,
        voter_name: btn.dataset.removeName || 'this voter',
      };
      render();
      document.getElementById('remove-cancel-btn')?.focus();
    });
  });

  document.getElementById('reveal-btn')?.addEventListener('click', async () => {
    if (state.submitting || state.isOffline) return;
    state.error = '';
    state.submitting = true;
    state.pendingAction = 'reveal';
    render();
    try {
      const next = await api.revealRoom({
        code: state.code,
        hostToken: state.hostToken,
      });
      state.submitting = false;
      state.pendingAction = null;
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.error = parseApiError(err).message;
      render();
    }
  });

  document.getElementById('spin-btn')?.addEventListener('click', async () => {
    if (state.spinning || state.submitting || state.isOffline) return;
    state.error = '';
    state.spinning = true;
    state.pendingAction = 'spin';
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
          state.pendingAction = null;
          applyRoomUpdate(next);
          runDecodeReveal();
        }, 3950);
      } else {
        state.spinning = false;
        state.pendingAction = null;
        applyRoomUpdate(next);
      }
    } catch (err) {
      state.spinning = false;
      state.pendingAction = null;
      state.error = parseApiError(err).message;
      render();
      schedulePolling();
    }
  });

  document.getElementById('go-again-btn')?.addEventListener('click', async () => {
    if (state.submitting || state.isOffline) return;
    state.error = '';
    state.submitting = true;
    state.pendingAction = 'reset';
    render();
    try {
      const next = await api.resetRoom({
        code: state.code,
        hostToken: state.hostToken,
      });
      state.submitting = false;
      state.pendingAction = null;
      applyRoomUpdate(next);
    } catch (err) {
      state.submitting = false;
      state.pendingAction = null;
      state.error = parseApiError(err).message;
      render();
    }
  });
}

async function loadRoom(code) {
  roomEpoch += 1;
  state.screen = 'loading';
  state.error = '';
  state.errorCode = null;
  render();
  try {
    const roomState = await api.getRoomState({
      code,
      voterToken: state.voterToken,
      hostToken: state.hostToken,
    });
    applyRoomUpdate(roomState);
  } catch (err) {
    const parsed = parseApiError(err);
    state.screen = 'error';
    state.errorCode = parsed.code;
    state.error = parsed.message;
    render();
  }
}

async function init() {
  const themeState = initTheme(() => {
    // Re-render only to sync radiogroup indicator if needed (CSS reacts via data-theme immediately).
  });
  state.themePref = themeState.pref;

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
  await loadRoom(code);
}

// Global listeners: visibility, connectivity, fullscreen, Escape, crash safety
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    runPollTick(true);
    schedulePolling();
    scheduleCountdown();
  } else {
    stopPolling();
    stopCountdown();
  }
});

document.addEventListener('fullscreenchange', () => {
  state.isFullscreen = Boolean(document.fullscreenElement);
  if (state.room?.status === 'revealed') render();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (state.removeConfirmTarget) {
    state.removeConfirmTarget = null;
    render();
  } else if (state.shareModalOpen) {
    closeShareModal();
  }
});

window.addEventListener('online', () => {
  state.isOffline = false;
  render();
  if (state.screen === 'room') runPollTick(true);
});

window.addEventListener('offline', () => {
  state.isOffline = true;
  render();
});

window.addEventListener('error', () => {
  if (state.screen !== 'crash') {
    stopPolling();
    stopCountdown();
    state.screen = 'crash';
    render();
  }
});

window.addEventListener('unhandledrejection', () => {
  // Keep UI resilient; only switch to crash screen if nothing rendered yet.
  if (!appEl?.innerHTML) {
    state.screen = 'crash';
    render();
  }
});

init();
