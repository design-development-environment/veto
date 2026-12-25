import QRCode from 'qrcode';

export const QR_OPTIONS = {
  errorCorrectionLevel: 'M',
  margin: 2,
  width: 200,
  color: {
    dark: '#2B2B2B',
    light: '#FFFFFF',
  },
};

/**
 * Generates an offline, CSP-safe SVG QR code for the room share URL.
 * Always keeps a solid white quiet zone and dark modules for reliable scanning in dark mode.
 */
export async function generateQrCode(shareUrl) {
  const value = String(shareUrl ?? '').trim();
  if (!value) {
    throw new Error('Cannot generate QR code for an empty URL.');
  }
  const svg = await QRCode.toString(value, {
    ...QR_OPTIONS,
    type: 'svg',
  });
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return { svg, dataUrl };
}
