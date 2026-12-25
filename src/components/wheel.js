import { escapeHtml } from '../lib/logic.js';

const SLICE_COLORS = ['#FFD166', '#4ECDC4', '#FF6B6B', '#6ABE7A', '#F4A261', '#90E0EF', '#FFB5A7', '#CDB4DB'];

function polarToCartesian(cx, cy, r, angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function truncateLabel(label, max = 14) {
  const text = String(label ?? '').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function renderSpinWheelSvg(options) {
  const count = Math.max(2, options.length);
  const cx = 150;
  const cy = 150;
  const r = 138;
  const slice = 360 / count;

  const wedges = options
    .map((opt, idx) => {
      const startAngle = idx * slice;
      const endAngle = startAngle + slice;
      const start = polarToCartesian(cx, cy, r, endAngle);
      const end = polarToCartesian(cx, cy, r, startAngle);
      const largeArc = slice > 180 ? 1 : 0;
      const fill = SLICE_COLORS[idx % SLICE_COLORS.length];
      const midAngle = startAngle + slice / 2;
      const labelPos = polarToCartesian(cx, cy, r * 0.62, midAngle);
      const textRotate = midAngle - 90;
      const flip = textRotate > 90 && textRotate < 270 ? textRotate + 180 : textRotate;

      return `
        <path
          d="M ${cx} ${cy} L ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 0 ${end.x.toFixed(2)} ${end.y.toFixed(2)} Z"
          fill="${fill}"
          stroke="#2B2B2B"
          stroke-width="3"
        />
        <text
          x="${labelPos.x.toFixed(2)}"
          y="${labelPos.y.toFixed(2)}"
          fill="#2B2B2B"
          font-family="Quicksand, sans-serif"
          font-weight="700"
          font-size="13"
          text-anchor="middle"
          dominant-baseline="middle"
          transform="rotate(${flip.toFixed(2)} ${labelPos.x.toFixed(2)} ${labelPos.y.toFixed(2)})"
        >${escapeHtml(truncateLabel(opt.label))}</text>
      `;
    })
    .join('');

  return `
    <div class="wheel-stage" aria-label="Tie-breaker spin wheel">
      <div class="wheel-pointer" aria-hidden="true">▼</div>
      <div class="wheel-rotor" id="wheel-rotor">
        <svg viewBox="0 0 300 300" width="280" height="280" role="img" aria-label="Wheel of tied options">
          <circle cx="${cx}" cy="${cy}" r="${r + 4}" fill="#2B2B2B" />
          ${wedges}
          <circle cx="${cx}" cy="${cy}" r="22" fill="#FFF7EE" stroke="#2B2B2B" stroke-width="4" />
          <text
            x="${cx}"
            y="${cy + 1}"
            text-anchor="middle"
            dominant-baseline="middle"
            font-family="Bebas Neue, sans-serif"
            font-size="14"
            fill="#2B2B2B"
            letter-spacing="1"
          >VETO</text>
        </svg>
      </div>
    </div>
  `;
}
