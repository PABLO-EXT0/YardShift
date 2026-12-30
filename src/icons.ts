// Crisp 1.5px stroke SVG line icons for YardShift (Overpass) — zero emojis.

export type IconName =
  | 'logo'
  | 'board'
  | 'truck'
  | 'rules'
  | 'sync'
  | 'plus'
  | 'search'
  | 'undo'
  | 'copy'
  | 'paste'
  | 'spark'
  | 'calendar'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronDown'
  | 'moreVertical'
  | 'lock'
  | 'unlock'
  | 'trash'
  | 'edit'
  | 'alert'
  | 'check'
  | 'x'
  | 'upload'
  | 'download'
  | 'shield'
  | 'phone'
  | 'wifi'
  | 'refresh'
  | 'grip'
  | 'arrowUp'
  | 'arrowDown'
  | 'settings'
  | 'backup'
  | 'bell'
  | 'bellOff';

const PATHS: Record<Exclude<IconName, 'logo'>, string> = {
  board:
    '<rect x="3" y="3.5" width="18" height="17" rx="2.5"/><path d="M3 9h18M9 9v11.5M15 9v11.5"/>',
  truck:
    '<path d="M2.5 6.5h11v9.5h-11zM13.5 9.5h4.2l2.8 3.2V16h-7z"/><circle cx="7" cy="17.2" r="2"/><circle cx="17" cy="17.2" r="2"/>',
  rules:
    '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  sync:
    '<path d="M19.5 11.5a7.5 7.5 0 0 0-13.2-4.8L4 9"/><path d="M4 4.5V9h4.5"/><path d="M4.5 12.5a7.5 7.5 0 0 0 13.2 4.8L20 15"/><path d="M20 19.5V15h-4.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  undo: '<path d="M7.5 8H4V4.5"/><path d="M4.5 8.2A8 8 0 1 1 5.6 17"/>',
  copy:
    '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6.2A1.7 1.7 0 0 0 13.8 4.5H6.2a1.7 1.7 0 0 0-1.7 1.7v7.6a1.7 1.7 0 0 0 1.7 1.7h2.3"/>',
  paste:
    '<rect x="5" y="5.5" width="14" height="15" rx="2"/><path d="M9 5.5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1H9z"/><path d="M9 12h6M9 15.5h4"/>',
  spark:
    '<path d="M12 3.5l1.9 5.4L19.5 11l-5.6 2.1L12 18.5l-1.9-5.4L4.5 11l5.6-2.1z"/><path d="M18.5 4.5v3M17 6h3"/>',
  calendar:
    '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 9.5h17M8 3v3.5M16 3v3.5M8 13.5h2M14 13.5h2"/>',
  chevronLeft: '<path d="M14.5 6l-6 6 6 6"/>',
  chevronRight: '<path d="M9.5 6l6 6-6 6"/>',
  chevronDown: '<path d="M6 9.5l6 6 6-6"/>',
  moreVertical:
    '<circle cx="12" cy="6" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="18" r="1.2" fill="currentColor" stroke="none"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7"/>',
  unlock:
    '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.8a4 4 0 0 1 7.6-1.7"/>',
  trash:
    '<path d="M4.5 7h15M9.5 7V4.8a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1V7"/><path d="M6.8 7l.8 11.7a1.8 1.8 0 0 0 1.8 1.8h5.2a1.8 1.8 0 0 0 1.8-1.8L17.2 7"/><path d="M10.2 11v5.5M13.8 11v5.5"/>',
  edit: '<path d="M15.8 4.4l3.8 3.8L8.4 19.4H4.6v-3.8z"/><path d="M13.2 7l3.8 3.8"/>',
  alert:
    '<path d="M12 4L3.2 19.2a1 1 0 0 0 .9 1.5h15.8a1 1 0 0 0 .9-1.5z"/><path d="M12 9.5v4.5M12 17h.01"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  upload:
    '<path d="M12 15.5V4.5M7.5 9L12 4.5 16.5 9"/><path d="M4.5 15.5v3a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-3"/>',
  download:
    '<path d="M12 4.5v11M7.5 11L12 15.5 16.5 11"/><path d="M4.5 15.5v3a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-3"/>',
  shield:
    '<path d="M12 3.2l7 2.8v5.5c0 4.6-2.9 8.1-7 9.5-4.1-1.4-7-4.9-7-9.5V6z"/><path d="M9.2 12.1l1.9 1.9 3.8-4"/>',
  phone:
    '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M10.5 17.5h3"/>',
  wifi:
    '<path d="M3.5 9.5a12.5 12.5 0 0 1 17 0"/><path d="M6.8 12.9a8 8 0 0 1 10.4 0"/><path d="M10 16.2a3.5 3.5 0 0 1 4 0"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/>',
  refresh:
    '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L20 9.5"/><path d="M20 4.5v5h-5"/>',
  grip:
    '<circle cx="9" cy="6.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="6.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="17.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="17.5" r="1.2" fill="currentColor" stroke="none"/>',
  arrowUp: '<path d="M12 19V5.5M6.5 11L12 5.5l5.5 5.5"/>',
  arrowDown: '<path d="M12 5v13.5M6.5 13L12 18.5l5.5-13"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 0 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5v.2a2 2 0 0 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 0 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 0 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 0 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1h.2a2 2 0 0 1 0 4h-.2a1.6 1.6 0 0 0-1.5 1z"/>',
  backup:
    '<path d="M5 12a7 7 0 1 0 2.1-5L4.5 9.5"/><path d="M4.5 4.8v4.7h4.7"/><path d="M12 8.2V12l2.6 1.8"/>',
  bell:
    '<path d="M6.5 16.5h11l-1.5-2.2V10a4 4 0 0 0-8 0v4.3z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  bellOff:
    '<path d="M9.6 6.2A4 4 0 0 1 16 9.5V11"/><path d="M17.5 16.5H6.5l1.5-2.2V10a4 4 0 0 1 .4-1.7"/><path d="M10 19a2 2 0 0 0 4 0"/><path d="M4 4l16 16"/>',
};

// Fix arrowDown path (was symmetric typo check — ensure clean downward chevron)
PATHS.arrowDown = '<path d="M12 5v13.5M6.5 13L12 18.5 17.5 13"/>';

/**
 * Returns an inline SVG string for the given icon name.
 * All icons use stroke="currentColor", stroke-width="1.5", fill="none", round caps/joins.
 */
export function icon(name: IconName, size = 16, className = ''): string {
  const cls = className ? ` class="ys-icon ${className}"` : ' class="ys-icon"';
  if (name === 'logo') {
    return `<svg${cls} width="${size}" height="${size}" viewBox="0 0 28 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polygon points="2,4 9.5,4 15.5,12 9.5,20 2,20 8,12" fill="currentColor" stroke="none"/>
      <polygon points="12.5,4 20,4 26,12 20,20 12.5,20 18.5,12" fill="currentColor" fill-opacity="0.72" stroke="none"/>
    </svg>`;
  }
  const body = PATHS[name] ?? '';
  return `<svg${cls} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}
