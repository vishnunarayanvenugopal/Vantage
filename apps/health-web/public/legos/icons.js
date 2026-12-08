/** 24×24 stroke icons. Unknown names return null so the caller can skip them. */

import { svgNode } from './dom.js';

const paths = {
  check: ['M5 12.5 9.5 17 19 7.5'],
  x: ['M6 6 18 18', 'M18 6 6 18'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  search: ['M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14z', 'M16.5 16.5 21 21'],
  settings: ['M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M12 3v2', 'M12 19v2', 'M3 12h2', 'M19 12h2', 'M5.6 5.6l1.5 1.5', 'M16.9 16.9l1.5 1.5', 'M18.4 5.6l-1.5 1.5', 'M7.1 16.9l-1.5 1.5'],
  refresh: ['M20 12a8 8 0 1 1-2.6-5.9', 'M20 4v5h-5'],
  star: ['M12 3.5 14.5 9l6 .5-4.6 3.8 1.5 5.7L12 16.8 6.6 19l1.5-5.7L3.5 9.5 9.5 9z'],
  heart: ['M12 19s-7-4.4-7-9a4 4 0 0 1 7-2 4 4 0 0 1 7 2c0 4.6-7 9-7 9z'],
  trophy: ['M8 21h8', 'M12 17v4', 'M7 4h10v5a5 5 0 0 1-10 0z', 'M7 6H4.5v1.5A3.5 3.5 0 0 0 8 11', 'M17 6h2.5v1.5A3.5 3.5 0 0 1 16 11'],
  sparkle: ['M12 3.5 13.4 9 19 10.2 13.4 11.6 12 17.5 10.6 11.6 5 10.2 10.6 9z', 'M18 15.5 18.7 17.3 20.5 18 18.7 18.7 18 20.5 17.3 18.7 15.5 18 17.3 17.3z'],
  bell: ['M6 16V11a6 6 0 1 1 12 0v5l1.5 2H4.5z', 'M10 19a2 2 0 0 0 4 0'],
  target: ['M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M12 12h.01'],
  'arrow-up': ['M12 19V5', 'M6 11l6-6 6 6'],
  'arrow-down': ['M12 5v14', 'M6 13l6 6 6-6'],
  'arrow-left': ['M19 12H5', 'M11 6l-6 6 6 6'],
  'arrow-right': ['M5 12h14', 'M13 6l6 6-6 6'],
  'trending-up': ['M3 17l6-6 4 4 8-8', 'M14 7h7v7'],
  'trending-down': ['M3 7l6 6 4-4 8 8', 'M14 17h7v-7'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  calendar: ['M4 5h16v15H4z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
  sun: ['M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z', 'M12 2.5v2', 'M12 19.5v2', 'M2.5 12h2', 'M19.5 12h2', 'M5 5l1.5 1.5', 'M17.5 17.5 19 19', 'M19 5l-1.5 1.5', 'M6.5 17.5 5 19'],
  moon: ['M20 14.5A8 8 0 0 1 9.5 4 7 7 0 1 0 20 14.5z'],
  scale: ['M12 3v18', 'M5 21h14', 'M4 8h16', 'M4 8l3.2 6.2a3.2 3.2 0 0 1-6.4 0z', 'M20 8l3.2 6.2a3.2 3.2 0 0 1-6.4 0z'],
  droplet: ['M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z'],
  activity: ['M3 12h4l2.5-6 5 12L17 12h4'],
  'heart-pulse': ['M3 12h3l2-4 3 8 2-4h3', 'M19.5 8.5A4 4 0 0 0 12 6a4 4 0 0 0-7 3c0 4.5 7 8.5 7 8.5s1.2-.7 2.6-1.8'],
  flame: ['M12 3s1 3 1 4.5c1.2-.8 2-2 2-2 1.5 2 3 4 3 7a6 6 0 0 1-12 0c0-2 .8-3.4 1.6-4.4.6 1.4 1.6 2.2 2.4 2.4C10 9 10.2 7 12 3z'],
  beef: ['M8 14c-3 0-5-2-5-4.5S6 5 9.5 5c1.2 0 2 .4 2.5 1.2C12.6 5.4 13.6 5 15 5c3.2 0 6 2.2 6 5.2 0 2.2-1.4 3.6-3 4.3-.6 2.2-2.4 4.5-5.2 4.5-2.4 0-3.8-1.6-4.8-5z', 'M9 10h.01', 'M14 9h.01'],
  apple: ['M12 21c-4 0-7-3-7-7 0-5 3.2-8 7-8s7 3 7 8c0 4-3 7-7 7z', 'M12 6c0-2 1.2-3.5 3-4', 'M14.5 5.5c1 .2 2 .2 3-.2'],
  coffee: ['M5 8h11v6a5 5 0 0 1-5 5H9a5 5 0 0 1-4-5z', 'M16 9h2.2a2.3 2.3 0 0 1 0 4.6H16', 'M8 3v2', 'M12 3v2'],
  wallet: ['M3 7h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M3 7V6a2 2 0 0 1 2-2h11', 'M16 13h3'],
  'credit-card': ['M3 6h18v12H3z', 'M3 10h18', 'M7 15h4'],
  coins: ['M8 8h6a4 4 0 0 1 0 8H8', 'M8 8a4 4 0 1 0 0 8', 'M8 12h6'],
  briefcase: ['M4 8h16v11H4z', 'M9 8V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2', 'M4 13h16'],
  user: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M5 20a7 7 0 0 1 14 0'],
  home: ['M4 11.5 12 4l8 7.5', 'M6 10.5V20h12v-9.5'],
  'chart-line': ['M4 19V5', 'M4 19h16', 'M7 14l4-4 3 3 5-6'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v6', 'M12 8h.01'],
  alert: ['M12 4 21 19H3z', 'M12 10v4', 'M12 16.5h.01'],
  edit: ['M4 20h4l11-11-4-4L4 16z', 'M13 7l4 4'],
  trash: ['M5 7h14', 'M9 7V5h6v2', 'M7 7l1 13h8l1-13'],
  copy: ['M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1'],
  download: ['M12 4v10', 'M8 10l4 4 4-4', 'M5 19h14'],
  upload: ['M12 16V6', 'M8 10l4-4 4 4', 'M5 19h14'],
  eye: ['M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  lock: ['M7 11h10v9H7z', 'M9 11V8a3 3 0 0 1 6 0v3'],
  play: ['M8 5.5v13l11-6.5z'],
  pause: ['M7 5h3v14H7z', 'M14 5h3v14h-3z'],
  stop: ['M7 7h10v10H7z'],
  share: ['M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M8.5 10.5l7-3.5', 'M8.5 13.5l7 3.5'],
  dumbbell: ['M6 9v6', 'M3 10v4', 'M18 9v6', 'M21 10v4', 'M6 12h12'],
  utensils: ['M6 3v8', 'M4 3v5a2 2 0 0 0 4 0V3', 'M6 11v10', 'M16 3c-1.5 3-1.5 6 0 8v10', 'M16 3c1.5 3 1.5 6 0 8']
};

export function iconNames() {
  return Object.keys(paths);
}

export function hasIcon(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(paths, name);
}

export function iconSvg(name) {
  const drawing = paths[name];
  if (!drawing) return null;
  const svg = svgNode('svg', {
    viewBox: '0 0 24 24',
    width: '24',
    height: '24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.75',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false'
  });
  for (const d of drawing) svg.append(svgNode('path', { d }));
  return svg;
}
