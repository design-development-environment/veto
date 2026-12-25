export const MIN_OPTIONS = 3;
export const MAX_OPTIONS = 8;
export const MAX_OPTION_LENGTH = 80;
export const MAX_TITLE_LENGTH = 80;
export const MAX_NAME_LENGTH = 32;
export const MAX_VOTERS_PER_ROUND = 50;
export const MAX_DEADLINE_HOURS = 168;

export const DEFAULT_LIMITS = {
  min_options: MIN_OPTIONS,
  max_options: MAX_OPTIONS,
  max_option_length: MAX_OPTION_LENGTH,
  max_title_length: MAX_TITLE_LENGTH,
  max_name_length: MAX_NAME_LENGTH,
  max_voters_per_round: MAX_VOTERS_PER_ROUND,
  max_deadline_hours: MAX_DEADLINE_HOURS,
};

export const DEFAULT_TITLE = 'What are we doing?';

export const ROAST_LINES = [
  'You people are impossible. Try again.',
  'Congrats, everyone is staying home and staring at the wall.',
  'Peak "anything is fine" energy — zero survivors, maximum drama.',
  'Order toast and reconsider your friendships.',
  'Every single option got axed. Honestly, impressive teamwork.',
];

export const ERROR_MESSAGES = {
  ROOM_NOT_FOUND: "Couldn't find that Veto link. Double-check it?",
  ROOM_EXPIRED: 'This room has expired.',
  INVALID_OPTIONS: 'Add 3 to 8 different options to start.',
  INVALID_NAME: 'Drop your name so the group knows who voted.',
  INVALID_VOTE: "One veto max, and you can't thumbs-up what you vetoed.",
  ALREADY_VOTED: 'Your veto is already locked in for this round.',
  VOTING_CLOSED: 'Too slow! Picks are already revealed.',
  DEADLINE_PASSED: 'Voting closed when the deadline passed. Waiting for the host to reveal!',
  INVALID_DEADLINE: 'Pick a future deadline within the next 7 days.',
  MAX_VOTERS_REACHED: 'This room is full (50/50 votes).',
  VOTER_NOT_FOUND: "That ballot isn't in this round anymore.",
  NOT_HOST: 'Only the host can do that.',
  NO_VOTES_YET: 'Wait for at least one vote before revealing!',
  NOT_REVEALED: 'Reveal the picks first!',
  NOT_TIE: 'No tie to break!',
  RATE_LIMITED: 'Slow down a sec — try again in a minute.',
  NETWORK_ERROR: "Couldn't save. Check your connection and try again.",
  CONFIG_MISSING: "App isn't connected to Supabase yet.",
};

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function cleanText(value, maxLength) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function getEffectiveLimits(room) {
  const src = room?.limits;
  if (!src || typeof src !== 'object') return { ...DEFAULT_LIMITS };
  return {
    min_options: Number(src.min_options) || MIN_OPTIONS,
    max_options: Number(src.max_options) || MAX_OPTIONS,
    max_option_length: Number(src.max_option_length) || MAX_OPTION_LENGTH,
    max_title_length: Number(src.max_title_length) || MAX_TITLE_LENGTH,
    max_name_length: Number(src.max_name_length) || MAX_NAME_LENGTH,
    max_voters_per_round: Number(src.max_voters_per_round) || MAX_VOTERS_PER_ROUND,
    max_deadline_hours: Number(src.max_deadline_hours) || MAX_DEADLINE_HOURS,
  };
}

export function validateOptions(rawOptions, limits = DEFAULT_LIMITS) {
  const minOpt = limits.min_options ?? MIN_OPTIONS;
  const maxOpt = limits.max_options ?? MAX_OPTIONS;
  const maxLen = limits.max_option_length ?? MAX_OPTION_LENGTH;

  const cleaned = rawOptions
    .map((item) => cleanText(item, maxLen))
    .filter(Boolean);

  if (cleaned.length < minOpt) {
    return {
      ok: false,
      code: 'INVALID_OPTIONS',
      message: `Add at least ${minOpt} options (${cleaned.length}/${minOpt}).`,
      options: cleaned,
    };
  }
  if (cleaned.length > maxOpt) {
    return {
      ok: false,
      code: 'INVALID_OPTIONS',
      message: `Keep it tight — ${maxOpt} options max.`,
      options: cleaned,
    };
  }

  const seen = new Set();
  for (const label of cleaned) {
    const key = label.toLowerCase();
    if (seen.has(key)) {
      return {
        ok: false,
        code: 'INVALID_OPTIONS',
        message: `Duplicate option: "${label}". Make every pick unique.`,
        options: cleaned,
      };
    }
    seen.add(key);
  }

  return { ok: true, code: null, message: '', options: cleaned };
}

export function validateVoterName(rawName, maxLength = MAX_NAME_LENGTH) {
  const name = cleanText(rawName, maxLength);
  if (!name) {
    return { ok: false, code: 'INVALID_NAME', message: ERROR_MESSAGES.INVALID_NAME, name: '' };
  }
  return { ok: true, code: null, message: '', name };
}

export function validateDeadline(deadlineInput, nowMs = Date.now(), maxHours = MAX_DEADLINE_HOURS) {
  if (deadlineInput === null || deadlineInput === undefined || String(deadlineInput).trim() === '') {
    return { ok: true, code: null, message: '', iso: null };
  }

  const parsedMs =
    typeof deadlineInput === 'number' ? deadlineInput : Date.parse(String(deadlineInput));
  if (!Number.isFinite(parsedMs)) {
    return {
      ok: false,
      code: 'INVALID_DEADLINE',
      message: ERROR_MESSAGES.INVALID_DEADLINE,
      iso: null,
    };
  }

  const maxMs = nowMs + maxHours * 60 * 60 * 1000;
  if (parsedMs <= nowMs || parsedMs > maxMs) {
    const days = Math.round(maxHours / 24);
    return {
      ok: false,
      code: 'INVALID_DEADLINE',
      message:
        maxHours % 24 === 0
          ? `Pick a future deadline within the next ${days} ${days === 1 ? 'day' : 'days'}.`
          : `Pick a future deadline within the next ${maxHours} hours.`,
      iso: null,
    };
  }

  return { ok: true, code: null, message: '', iso: new Date(parsedMs).toISOString() };
}

export function toLocalDateTimeInputValue(isoOrMs) {
  if (!isoOrMs) return '';
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromLocalDateTimeInputValue(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toISOString();
}

export function formatCountdown(deadlineIso, nowMs = Date.now()) {
  if (!deadlineIso) return null;
  const deadlineMs = Date.parse(deadlineIso);
  if (!Number.isFinite(deadlineMs)) return null;
  const diffMs = deadlineMs - nowMs;
  if (diffMs <= 0) {
    return { expired: true, label: 'Deadline passed', shortLabel: 'Closed' };
  }
  const totalSec = Math.ceil(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (days >= 1) {
    const label = hours > 0 ? `${days}d ${hours}h left` : `${days}d left`;
    return { expired: false, label, shortLabel: label };
  }
  if (hours >= 1) {
    const label = `${hours}h ${minutes}m left`;
    return { expired: false, label, shortLabel: label };
  }
  if (minutes >= 1) {
    const label = `${minutes}m ${seconds}s left`;
    return { expired: false, label, shortLabel: `${minutes}m left` };
  }
  const label = `${seconds}s left`;
  return { expired: false, label, shortLabel: label };
}

export function isDeadlinePassed(room, nowMs = Date.now()) {
  if (!room?.voting_deadline_at) return false;
  const deadlineMs = Date.parse(room.voting_deadline_at);
  if (!Number.isFinite(deadlineMs)) return false;
  return nowMs >= deadlineMs;
}

export function formatVotedCountLabel(voterCount, limits = DEFAULT_LIMITS) {
  const count = Number(voterCount) || 0;
  const max = limits?.max_voters_per_round ?? MAX_VOTERS_PER_ROUND;
  if (count >= max || count >= 10) {
    return `${count} / ${max} voted`;
  }
  return `${count} voted`;
}

export function shouldShowRosterRemovalNotice(prevRoom, nextRoom) {
  if (!prevRoom || !nextRoom) return false;
  if (prevRoom.code !== nextRoom.code) return false;
  if (prevRoom.round_number !== nextRoom.round_number) return false;
  if (nextRoom.status !== 'voting') return false;
  return prevRoom.my_vote?.has_submitted === true && nextRoom.my_vote?.has_submitted === false;
}

export function isFatalErrorCode(code) {
  return code === 'ROOM_NOT_FOUND' || code === 'ROOM_EXPIRED' || code === 'CONFIG_MISSING';
}

export function hasBallotSelection(vetoedOptionId, thumbedOptionIds) {
  if (vetoedOptionId) return true;
  if (!thumbedOptionIds) return false;
  if (typeof thumbedOptionIds.size === 'number') return thumbedOptionIds.size > 0;
  return Array.isArray(thumbedOptionIds) && thumbedOptionIds.length > 0;
}

export function shouldConfirmEmptyBallot(
  vetoedOptionId,
  thumbedOptionIds,
  alreadyConfirmed = false,
) {
  return !hasBallotSelection(vetoedOptionId, thumbedOptionIds) && !alreadyConfirmed;
}

export function parseApiError(error) {
  if (!error) return { code: 'NETWORK_ERROR', message: ERROR_MESSAGES.NETWORK_ERROR };
  if (typeof error.code === 'string' && ERROR_MESSAGES[error.code]) {
    return { code: error.code, message: ERROR_MESSAGES[error.code] };
  }

  const raw = String(error.message ?? error.error_description ?? error ?? '');
  const prefixMatch = raw.match(/^([A-Z_]{3,}):\s*/);
  if (prefixMatch && ERROR_MESSAGES[prefixMatch[1]]) {
    return { code: prefixMatch[1], message: ERROR_MESSAGES[prefixMatch[1]] };
  }
  for (const code of Object.keys(ERROR_MESSAGES)) {
    if (raw.includes(code)) {
      return { code, message: ERROR_MESSAGES[code] };
    }
  }
  return { code: 'NETWORK_ERROR', message: raw || ERROR_MESSAGES.NETWORK_ERROR };
}

export function makeAppError(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : `${code}: ${ERROR_MESSAGES[code] ?? 'Error'}`);
  err.code = code;
  return err;
}

export function getRoomParams(locationLike = window.location) {
  const search = new URLSearchParams(locationLike.search ?? '');
  const code = (search.get('room') ?? '').trim().toLowerCase();
  const demo = search.get('demo') === '1';

  let hostTokenFromHash = null;
  const hash = String(locationLike.hash ?? '').replace(/^#/, '');
  if (hash) {
    const hashParams = new URLSearchParams(hash);
    const candidate = hashParams.get('host');
    if (candidate && candidate.trim().length >= 8) {
      hostTokenFromHash = candidate.trim();
    }
  }

  return {
    code: /^[a-z0-9_-]{4,24}$/.test(code) ? code : '',
    hostTokenFromHash,
    demo,
  };
}

export function buildShareUrl(code, origin = window.location.origin, demo = false) {
  const url = new URL('/', origin);
  url.searchParams.set('room', code);
  if (demo) url.searchParams.set('demo', '1');
  return url.toString();
}

export function buildHostUrl(code, hostToken, origin = window.location.origin, demo = false) {
  const share = buildShareUrl(code, origin, demo);
  return `${share}#host=${encodeURIComponent(hostToken)}`;
}

export function pickRoast(seed = '') {
  if (!seed) return ROAST_LINES[Math.floor(Math.random() * ROAST_LINES.length)];
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return ROAST_LINES[hash % ROAST_LINES.length];
}

export function orderRevealResults(results = [], winnerOptionId = null) {
  const vetoed = results.filter((r) => r.is_vetoed);
  const survivors = results
    .filter((r) => !r.is_vetoed)
    .sort((a, b) => {
      if (a.option_id === winnerOptionId) return -1;
      if (b.option_id === winnerOptionId) return 1;
      return (b.thumbs_count ?? 0) - (a.thumbs_count ?? 0);
    });
  return { vetoed, survivors };
}

export function scrambleText(target, progress) {
  const glyphs = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#*?';
  const revealCount = Math.floor(target.length * Math.max(0, Math.min(1, progress)));
  let out = '';
  for (let i = 0; i < target.length; i += 1) {
    const ch = target[i];
    if (ch === ' ' || i < revealCount) {
      out += ch;
    } else {
      out += glyphs[Math.floor(Math.random() * glyphs.length)];
    }
  }
  return out;
}

export function computeWheelRotation(options, winnerOptionId, currentDeg = 0, extraTurns = 6) {
  if (!options.length) return currentDeg;
  const idx = Math.max(
    0,
    options.findIndex((o) => (o.option_id ?? o.id) === winnerOptionId),
  );
  const slice = 360 / options.length;
  const targetMod = (360 - (idx * slice + slice / 2)) % 360;
  const base = Math.ceil(currentDeg / 360) * 360;
  return base + extraTurns * 360 + targetMod;
}

export function formatShortTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function formatShortDateTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return date.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return isoString;
  }
}
