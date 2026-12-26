/**
 * Minutes as a reader sees them, shared by the result cards (App.tsx, LengthTime.tsx) and the
 * lengths harness. Moved out of App.tsx unchanged on 2026-11-25 so the harness renders the same text.
 */
export function fmtHours(m: number) {
  const total = Math.round(m);
  const h = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

export function fmtMinutes(m: number) {
  if (m < 1) return "<1 min";
  if (m < 10) return `${m.toFixed(m < 3 ? 1 : 0)} min`;
  if (m >= 120) return fmtHours(m);
  return `${Math.round(m)} min`;
}

/** Notch labels are already whole minutes, so they format plainly. */
export function fmtNotch(m: number) {
  if (m < 1) return "<1 min";
  return m >= 120 ? fmtHours(m) : `${m} min`;
}
