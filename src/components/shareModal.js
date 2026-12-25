import { escapeHtml } from '../lib/logic.js';

export function renderShareModal({
  open,
  code,
  shareUrl,
  copied,
  qrDataUrl,
  qrError,
  canNativeShare,
}) {
  if (!open) return '';

  const qrContent = qrError
    ? `<p class="qr-fallback muted-sm center" role="alert">Couldn't draw QR code — use the copy link button instead.</p>`
    : qrDataUrl
      ? `<div class="qr-frame" role="img" aria-label="QR code to join room ${escapeHtml(code)}">
          <img src="${qrDataUrl}" alt="QR code to join room ${escapeHtml(code)}" width="200" height="200" />
        </div>`
      : `<div class="qr-frame qr-frame--loading" aria-label="Generating QR code">
          <div class="spinner" aria-hidden="true"></div>
        </div>`;

  return `
    <div class="modal-backdrop" id="share-modal-backdrop" role="presentation">
      <section
        class="modal"
        id="share-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-modal-title"
      >
        <div class="row">
          <div>
            <p class="eyebrow">Room ${escapeHtml(code)}</p>
            <h2 class="display display--md" id="share-modal-title">Share &amp; invite</h2>
          </div>
          <button
            type="button"
            class="btn btn--icon"
            id="share-modal-close"
            aria-label="Close share dialog"
          >×</button>
        </div>

        <div class="share-qr-wrap">
          ${qrContent}
          <div class="share-qr-actions">
            ${
              qrDataUrl && !qrError
                ? `<button type="button" class="btn btn--ghost btn--sm" id="download-qr-btn">Download QR</button>`
                : ''
            }
          </div>
        </div>

        <div class="field">
          <label class="label" for="share-modal-url">Shareable link (safe for group chats)</label>
          <div class="share-box">
            <input
              type="text"
              class="input"
              id="share-modal-url"
              readonly
              value="${escapeHtml(shareUrl)}"
              aria-label="Shareable room link"
            />
            <button type="button" class="btn btn--teal btn--sm" id="modal-copy-link-btn">
              ${copied ? 'Copied!' : 'Copy'}
            </button>
          </div>
        </div>

        ${
          canNativeShare
            ? `<button type="button" class="btn btn--primary" id="native-share-btn">Share via app…</button>`
            : ''
        }

        <p class="muted-sm center">No login needed. Host controls stay only on this device.</p>
      </section>
    </div>
  `;
}

export function renderRemoveConfirmModal({ target }) {
  if (!target) return '';
  return `
    <div class="modal-backdrop" id="remove-modal-backdrop" role="presentation">
      <section
        class="modal modal--sm"
        id="remove-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="remove-modal-title"
      >
        <h2 class="display display--md" id="remove-modal-title">Remove ballot?</h2>
        <p class="lede">
          Remove <strong>${escapeHtml(target.voter_name)}</strong>'s ballot? Their picks won't be shown, and they can vote again this round.
        </p>
        <div class="modal-actions">
          <button type="button" class="btn btn--ghost" id="remove-cancel-btn">Cancel</button>
          <button type="button" class="btn btn--danger" id="remove-confirm-btn">Remove ballot</button>
        </div>
      </section>
    </div>
  `;
}
