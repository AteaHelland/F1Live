// Deleted laps, read from race control's messages (there is no feed for them). As worded in 2026:
//   CAR 31 (OCO) TIME 1:53.563 DELETED - TRACK LIMITS AT TURN 10 LAP 13 12:51:46
//   CAR 44 (HAM) LAP  DELETED - TRACK LIMITS AT TURN 3 LAP 7 16:31:44 (PIT)
//   CAR 43 (COL) TIME 1:39.173 WILL BE REINSTATED
//   BLACK AND WHITE FLAG FOR CAR 2 (SAR) - TRACK LIMITS
export function parseDeleted(text) {
  const m = String(text || '').toUpperCase().replace(/\s+/g, ' ').trim();
  const flag = /^BLACK AND WHITE FLAG FOR CAR (\d+)\b(?: \([^)]*\))?(?: ?- ?(.+?))?(?: \([\d:]+\))?$/.exec(m);
  if (flag) return { kind: 'flag', car: flag[1], reason: flag[2] || '' };
  const x = /^(?:FIA STEWARDS: )?CAR (\d+) \([^)]*\) (?:TIME (\d+:\d\d\.\d{3})|LAP)\b(.*)$/.exec(m);
  if (!x) return null;
  const [, car, time = '', rest] = x;
  if (/\bREINSTATED\b/.test(rest)) return { kind: 'back', car, time };
  if (!/^ ?DELETED\b/.test(rest)) return null;
  const lap = /\bLAP (\d+)\b/.exec(rest)?.[1];
  return {
    kind: 'deleted', car, time, lap: lap ? Number(lap) : null, turn: /\bTURN (\d+)/.exec(rest)?.[1] || '',
    limits: /TRACK LIMITS/.test(rest), next: /NEXT LAP/.test(rest),
    reason: /DELETED - (.+?)(?: AT TURN \d+)?(?: LAP \d+.*| \(.*)?$/.exec(rest)?.[1] || '',
  };
}

// messages: [{ Utc, Message }] in order → { laps: [...], flagged: car number → the reasons
// for its black-and-white flags, whatever they were for }. A lap deleted at two corners is one
// lap; a reinstated one is left out.
export function deletedLaps(messages) {
  const laps = [], flagged = new Map();
  for (const msg of messages) {
    const d = parseDeleted(msg.Message);
    if (!d) continue;
    if (d.kind === 'flag') { flagged.set(d.car, [...(flagged.get(d.car) || []), d.reason]); continue; }
    if (d.kind === 'back') {
      for (let i = laps.length - 1; i >= 0; i--) {
        if (laps[i].car === d.car && (!d.time || laps[i].time === d.time)) { laps.splice(i, 1); break; }
      }
      continue;
    }
    const same = laps.find((l) => l.car === d.car && l.time === d.time && l.lap === d.lap && (d.time || (d.lap != null && !d.next)));
    if (same) { if (d.turn && !same.turns.includes(d.turn)) same.turns.push(d.turn); continue; }
    laps.push({ car: d.car, time: d.time, lap: d.lap, turns: d.turn ? [d.turn] : [], limits: d.limits, reason: d.reason, at: msg.Utc });
  }
  return { laps, flagged };
}
