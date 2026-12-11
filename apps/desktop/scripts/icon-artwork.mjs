/**
 * Tiger Database Studio artwork: a database cylinder whose rings are tiger
 * stripes. The stripe geometry is computed here; scripts/build-icons.mjs writes
 * the SVG files and renders the PNG/ICNS/ICO icons from them.
 *
 *   iconSvg()       full icon, 48 px and up (build-resources/icon.svg)
 *   iconSmallSvg()  16–32 px: bigger cylinder, three bold stripes, no shadows
 *   faviconSvg()    the cylinder alone: UI header and browser tab
 */

const f = (n) => n.toFixed(1);

function cylinderParts({ cx, rx, ry, top, bottom, stripes }) {
  const ring = (y, t) => [cx + rx * Math.cos(t), y + ry * Math.sin(t)];

  /**
   * Tapered stripe that follows the cylinder's curvature from one edge inward:
   * full thickness at the edge, easing to a sharp point. `slope` lowers the tip.
   */
  const stripe = ([y, side, reach, width, slope]) => {
    const steps = 48;
    const start = side === 'left' ? Math.PI : 0;
    const end = side === 'left' ? Math.PI * (1 - reach) : Math.PI * reach;
    const upper = [], lower = [];
    for (let i = 0; i <= steps; i++) {
      const k = i / steps;
      const [x, ringY] = ring(y, start + (end - start) * k);
      const center = ringY + slope * k * k;
      const half = (width / 2) * Math.pow(1 - k, 0.8);
      upper.push([x, center - half]);
      lower.push([x, center + half]);
    }
    // Run past the silhouette so the clip path gives a clean edge.
    const edgeX = side === 'left' ? cx - rx - 24 : cx + rx + 24;
    const points = [[edgeX, upper[0][1]], ...upper, ...lower.reverse(), [edgeX, lower.at(-1)[1]]];
    return 'M' + points.map(([x, py]) => `${f(x)} ${f(py)}`).join(' L') + ' Z';
  };

  return {
    body: `M${cx - rx} ${top} V${bottom} A${rx} ${ry} 0 0 0 ${cx + rx} ${bottom} V${top} Z`,
    stripes: stripes.map(stripe).join(' '),
    lid: `<ellipse cx="${cx}" cy="${top}" rx="${rx}" ry="${ry}" fill="url(#lid)" />`,
    lidRing: (width) =>
      `<ellipse cx="${cx}" cy="${top + ry * 0.05}" rx="${f(rx * 0.7)}" ry="${f(ry * 0.62)}" fill="none" stroke="#3b82f6" stroke-opacity="0.45" stroke-width="${width}" />`,
  };
}

const gradients = `
    <linearGradient id="cylinder" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ffffff" />
      <stop offset="0.4" stop-color="#e2e8f0" />
      <stop offset="1" stop-color="#94a3b8" />
    </linearGradient>
    <linearGradient id="lid" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff" />
      <stop offset="1" stop-color="#dbeafe" />
    </linearGradient>`;

const tile = (shadow) => `
    <linearGradient id="background" x1="0.15" y1="0" x2="0.85" y2="1">
      <stop offset="0" stop-color="#1e3a8a" />
      <stop offset="1" stop-color="#0b1533" />
    </linearGradient>
    <linearGradient id="gloss" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.09" />
      <stop offset="1" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>${shadow ? `
    <filter id="shadow" x="-10%" y="-10%" width="120%" height="125%">
      <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#000000" flood-opacity="0.35" />
    </filter>
    <filter id="soft" x="-15%" y="-15%" width="130%" height="135%">
      <feDropShadow dx="0" dy="12" stdDeviation="14" flood-color="#000000" flood-opacity="0.4" />
    </filter>` : ''}`;

const tileShapes = (shadow) => `
  <!-- Background -->
  <rect x="100" y="100" width="824" height="824" rx="184" fill="url(#background)"${shadow ? ' filter="url(#shadow)"' : ''} />
  <rect x="100" y="100" width="824" height="412" rx="184" fill="url(#gloss)" />`;

const cylinder = (parts, ringWidth, filter) => `
  <!-- Database cylinder with tiger stripes -->
  <g${filter ? ' filter="url(#soft)"' : ''}>
    <path d="${parts.body}" fill="url(#cylinder)" />
    <path clip-path="url(#body)" fill="#0f172a" d="${parts.stripes}" />
    ${parts.lid}
    ${parts.lidRing(ringWidth)}
  </g>`;

const header = (text) => `  <!--
${text}
  -->`;

// Full icon.
const full = cylinderParts({
  cx: 512, rx: 236, ry: 68, top: 292, bottom: 712,
  stripes: [
    [372, 'left', 0.54, 74, 30],
    [432, 'right', 0.46, 62, 24],
    [496, 'left', 0.4, 56, 20],
    [552, 'right', 0.56, 74, 30],
    [618, 'left', 0.5, 68, 26],
    [670, 'right', 0.38, 52, 16],
  ],
});

export const iconSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
${header(`    Tiger Database Studio application icon (source): a database cylinder whose
    rings are tiger stripes. Sizes up to 32 px use icon-small.svg instead.
    1024×1024 canvas; 824×824 artwork plus shadow, following the macOS icon grid.
    Generated with the PNG/ICNS/ICO outputs by scripts/build-icons.mjs.`)}
  <defs>${tile(true)}${gradients}
    <clipPath id="body"><path d="${full.body}" /></clipPath>
  </defs>
${tileShapes(true)}
${cylinder(full, 10, true)}
</svg>
`;

// Small icon: bigger cylinder, three bold stripes, no shadows.
const smallStripes = [
  [400, 'left', 0.6, 120, 36],
  [520, 'right', 0.6, 120, 36],
  [640, 'left', 0.56, 110, 30],
];
const small = cylinderParts({ cx: 512, rx: 300, ry: 84, top: 262, bottom: 742, stripes: smallStripes });

export const iconSmallSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
${header(`    Tiger Database Studio icon, simplified for 16–32 px (Windows .ico small sizes):
    a bigger cylinder with three bold stripes and no shadows.
    Generated by scripts/build-icons.mjs.`)}
  <defs>${tile(false)}${gradients}
    <clipPath id="body"><path d="${small.body}" /></clipPath>
  </defs>
${tileShapes(false)}
${cylinder(small, 18, false)}
</svg>
`;

// Favicon: the cylinder alone, filling its square.
const mark = cylinderParts({ cx: 512, rx: 360, ry: 100, top: 210, bottom: 814, stripes: [
  [370, 'left', 0.6, 140, 40],
  [520, 'right', 0.6, 140, 40],
  [670, 'left', 0.56, 128, 34],
] });

export const faviconSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="132 92 760 840">
  <!-- Tiger Database Studio mark (UI header and browser tab). Generated by apps/desktop/scripts/build-icons.mjs. -->
  <defs>${gradients}
    <clipPath id="body"><path d="${mark.body}" /></clipPath>
  </defs>
${cylinder(mark, 22, false)}
</svg>
`;

