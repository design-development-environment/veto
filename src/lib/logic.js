export const MIN_OPTIONS = 3;
export const MAX_OPTIONS = 8;
export const MAX_OPTION_LENGTH = 80;
export const MAX_TITLE_LENGTH = 80;
export const MAX_NAME_LENGTH = 32;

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
  INVALID_OPTIONS: 'Add 3 to 8 different options to start.',
  INVALID_NAME: 'Drop your name so the group knows who voted.',
  INVALID_VOTE: "One veto max, and you can't thumbs-up what you vetoed.",
  ALREADY_VOTED: 'Your veto is already locked in for this round.',
  VOTING_CLOSED: 'Too slow! Picks are already revealed.',
  NOT_HOST: 'Only the host can do that.',
  NO_VOTES_YET: 'Wait for at least one vote before revealing!',
  NOT_REVEALED: 'Reveal the picks first!',
  NOT_TIE: 'No tie to break!',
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

export function validateOptions(rawOptions) {
  const cleaned = rawOptions
    .map((item) => cleanText(item, MAX_OPTION_LENGTH))
    .filter(Boolean);

  if (cleaned.length < MIN_OPTIONS) {
    return {
      ok: false,
      code: 'INVALID_OPTIONS',
      message: `Add at least ${MIN_OPTIONS} options (${cleaned.length}/${MIN_OPTIONS}).`,
      options: cleaned,
    };
  }
  if (cleaned.length > MAX_OPTIONS) {
    return {
      ok: false,
      code: 'INVALID_OPTIONS',
      message: `Keep it tight — ${MAX_OPTIONS} options max.`,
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

export function validateVoterName(rawName) {
  const name = cleanText(rawName, MAX_NAME_LENGTH);
  if (!name) {
    return { ok: false, code: 'INVALID_NAME', message: ERROR_MESSAGES.INVALID_NAME, name: '' };
  }
  return { ok: true, code: null, message: '', name };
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
  // Center of slice `idx` starts at `idx * slice + slice / 2` clockwise from 12 o'clock.
  // Rotating the wheel clockwise so that slice center sits at 12 o'clock (0 deg):
  const targetMod = (360 - (idx * slice + slice / 2)) % 360;
  const base = Math.ceil(currentDeg / 360) * 360;
  return base + extraTurns * 360 + targetMod;
}
