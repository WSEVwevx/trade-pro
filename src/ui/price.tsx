import { useState } from 'react';

/** Prices snap to the 0.25 tick; a price off the grid is refused with the reason. */
export function PriceInput({ label, value, onChange, placeholder }: { label: string; value: number | null; onChange: (v: number | null) => void; placeholder?: string }) {
  const [raw, setRaw] = useState(value === null ? '' : String(value)), [bad, setBad] = useState(false);
  return <input className={`price-in ${bad ? 'bad' : ''}`} inputMode="decimal" aria-label={label} placeholder={placeholder} aria-invalid={bad} title={bad ? 'Prices are on the 0.25 grid' : undefined} value={raw}
    onChange={(e) => { setRaw(e.target.value); const n = Number(e.target.value); if (e.target.value === '') { setBad(false); onChange(null); } else if (Number.isFinite(n) && n > 0 && Math.abs(n * 4 - Math.round(n * 4)) < 1e-9) { setBad(false); onChange(n); } else setBad(true); }} />;
}
