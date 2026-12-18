// Story character portraits for the dialog box: flat, hand-drawn SVG busts in the Vista Bay palette.
// Each one is drawn on a 96x96 grid and shown inside the round frame of #dlgIcon.
const INK = '#14161b';
const wrap = (bg, body) => `<svg viewBox="0 0 96 96" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
<circle cx="48" cy="48" r="48" fill="${bg}"/><g stroke="${INK}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round">${body}</g></svg>`;

export const PORTRAITS = {
  // Rico: fixer from the harbour. Slicked hair, mirrored shades, open collar, gold chain.
  rico: wrap('#ffb35c', `
<path d="M14 96c2-18 14-26 34-26s32 8 34 26z" fill="#f3e8d2"/>
<path d="M36 70l12 14 12-14" fill="#c98a5a"/>
<path d="M38 76q10 8 20 0" fill="none" stroke="#ffc23d" stroke-width="2.4"/>
<path d="M36 70l12 14-6 12h-10zM60 70l-12 14 6 12h10z" fill="#fff8ec"/>
<rect x="41" y="56" width="14" height="16" rx="4" fill="#c98a5a"/>
<ellipse cx="48" cy="44" rx="17" ry="20" fill="#d89a68"/>
<path d="M30 40c0-16 10-22 20-22 10 0 18 6 17 18-4-6-10-9-18-9-8 0-14 4-19 13z" fill="#2a1d18"/>
<path d="M33 41h12l2 3h2l2-3h12l-1 7c-1 3-3 4-6 4h-5c-2 0-3-2-4-4-1 2-2 4-4 4h-5c-3 0-5-1-6-4z" fill="${INK}"/>
<path d="M37 44l4-2M53 44l4-2" stroke="#7fc8ff" stroke-width="1.6"/>
<path d="M41 56q7 4 14 0" fill="none"/>
<path d="M44 58q4 3 8 0" fill="none" stroke-width="1.4"/>`),

  // Nina: mechanic. Rolled bandana, loose curls, grease smudge, overall strap with a wrench.
  nina: wrap('#58c6e8', `
<path d="M14 96c2-18 14-25 34-25s32 7 34 25z" fill="#3f6f9a"/>
<path d="M30 78v18M66 78v18" stroke-width="5" stroke="#2c5174"/>
<circle cx="30" cy="80" r="2.4" fill="#ffc23d"/><circle cx="66" cy="80" r="2.4" fill="#ffc23d"/>
<rect x="41" y="57" width="14" height="15" rx="4" fill="#8a5a3c"/>
<path d="M28 50c-4-16 4-30 20-30s24 12 21 30c-2 6-4 8-6 10l-2-14H35l-2 14c-3-2-4-5-5-10z" fill="#3a2418"/>
<ellipse cx="48" cy="45" rx="15" ry="18" fill="#a8704a"/>
<path d="M31 34c4-8 10-11 17-11s13 3 17 11c-6-3-11-4-17-4s-11 1-17 4z" fill="#ff6a3d"/>
<path d="M64 30l8-4-2 8z" fill="#ff6a3d"/>
<circle cx="42" cy="45" r="1.8" fill="${INK}" stroke="none"/><circle cx="55" cy="45" r="1.8" fill="${INK}" stroke="none"/>
<path d="M38 40q4-2 7 0M51 40q4-2 7 0" fill="none" stroke-width="1.6"/>
<path d="M43 54q5 3 10 0" fill="none" stroke-width="1.6"/>
<path d="M56 50l5 1" stroke="#3a2a22" stroke-width="2.6" opacity=".55"/>`),

  // Victor Kral: the old money of Vista Bay. Fedora, grey temples, moustache, pinstripe suit.
  vic: wrap('#e0606a', `
<path d="M12 96c2-19 14-27 36-27s34 8 36 27z" fill="#2b2d3a"/>
<path d="M28 80v16M38 76v20M58 76v20M68 80v16" stroke="#4a4d60" stroke-width="1.2"/>
<path d="M38 70l10 18 10-18z" fill="#f3e8d2"/>
<path d="M45 74h6l-1 6 2 10h-8l2-10z" fill="#a8202a"/>
<rect x="41" y="56" width="14" height="15" rx="4" fill="#c79878"/>
<path d="M30 48c-2-6-1-12 2-16h6v16zM66 48c2-6 1-12-2-16h-6v16z" fill="#c4c4c8"/>
<ellipse cx="48" cy="45" rx="16" ry="19" fill="#dcaa86"/>

<path d="M22 33c6-2 14-3 26-3s20 1 26 3c-2 3-8 4-26 4s-24-1-26-4z" fill="#3a2a22"/>
<path d="M34 31c0-8 4-14 14-14s14 6 14 14z" fill="#4a3628"/>
<path d="M34 28h28" stroke="#a8202a" stroke-width="3"/>
<path d="M40 45h5M51 45h5" stroke-width="2.4"/>
<path d="M39 41l6-1M51 40l6 1" stroke-width="1.6"/>
<path d="M40 53c3-2 5-2 8 0 3-2 5-2 8 0-3 2-5 3-8 1-3 2-5 1-8-1z" fill="#d8d8dc"/>`),

  // You: the newcomer in a white tee, same as the character in the city.
  you: wrap('#5cc98a', `
<path d="M14 96c2-18 14-26 34-26s32 8 34 26z" fill="#f6f4ee"/>
<path d="M40 70q8 6 16 0" fill="none"/>
<rect x="41" y="56" width="14" height="16" rx="4" fill="#c88c62"/>
<ellipse cx="48" cy="44" rx="16" ry="19" fill="#d79c70"/>
<path d="M31 42c-2-14 6-22 17-22 12 0 19 7 17 21-2-5-4-8-7-9-6 3-14 3-21 0-3 2-5 5-6 10z" fill="#1d1a18"/>
<circle cx="42" cy="45" r="1.9" fill="${INK}" stroke="none"/><circle cx="54" cy="45" r="1.9" fill="${INK}" stroke="none"/>
<path d="M39 40q3-1 6 0M51 40q3-1 6 0" fill="none" stroke-width="1.6"/>
<path d="M43 54q5 2 10-1" fill="none" stroke-width="1.6"/>`),

  // Marisol: the cartel boss. Long dark waves, gold hoops, red off-shoulder dress, a flower.
  mar: wrap('#ff79c8', `
<path d="M26 40c-4 20-2 40 4 56h36c6-16 8-36 4-56z" fill="#1a1216"/>
<path d="M16 96c2-14 10-22 20-24l12 6 12-6c10 2 18 10 20 24z" fill="#d03048"/>
<path d="M36 72c4 4 8 6 12 6s8-2 12-6" fill="none"/>
<rect x="42" y="56" width="12" height="16" rx="4" fill="#b0784e"/>
<ellipse cx="48" cy="44" rx="15" ry="19" fill="#c08458"/>
<path d="M33 40c0-14 6-22 15-22 10 0 16 8 15 22-4-8-9-12-15-12-6 4-10 8-15 12z" fill="#1a1216"/>
<circle cx="33" cy="54" r="4" fill="none" stroke="#ffc23d" stroke-width="2"/><circle cx="63" cy="54" r="4" fill="none" stroke="#ffc23d" stroke-width="2"/>
<path d="M38 44q4-3 8 0M50 44q4-3 8 0" fill="none" stroke-width="2"/>
<path d="M38 40l8-1M50 39l8 1" stroke-width="1.6"/>
<path d="M43 54q5 3 10 0" fill="#a8202a" stroke-width="1.8"/>
<g transform="translate(64 30)"><circle r="6" fill="#ff6a3d"/><circle r="2.2" fill="#ffc23d"/></g>`),
};
