// What race control and the stewards say, read from their messages (there is no feed for it). As worded:
//   FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 44 (HAM) - CAUSING A COLLISION
//   FIA STEWARDS: PENALTY SERVED - 5 SECOND TIME PENALTY FOR CAR 44 (HAM) - CAUSING A COLLISION
//   TURN 1 INCIDENT INVOLVING CARS 4 (NOR) AND 81 (PIA) NOTED - FORCING ANOTHER DRIVER OFF THE TRACK
//   FIA STEWARDS: TURN 1 INCIDENT INVOLVING CARS 4 (NOR) AND 81 (PIA) UNDER INVESTIGATION - …
export function parsePenalty(text) {
  const m = String(text || '').toUpperCase();
  if (!/PENALTY|GRID DROP/.test(m) || /NO FURTHER|NOTED|UNDER INVESTIGATION|WILL BE INVESTIGATED/.test(m)) return null;
  const car = /\bCAR (\d+)/.exec(m)?.[1];
  if (!car) return null;
  let x, kind, secs = 0;
  if ((x = /(\d+) SECOND TIME PENALTY/.exec(m))) { kind = 'time'; secs = Number(x[1]); }
  else if (/DRIVE[ -]?THROUGH/.test(m)) kind = 'dt';
  else if ((x = /(\d+) SECOND STOP[ -]?(?:\/|AND|&)[ -]?GO/.exec(m))) { kind = 'sg'; secs = Number(x[1]); }
  else if (/STOP[ -]?(?:\/|AND|&)[ -]?GO/.test(m)) kind = 'sg';
  else if ((x = /(\d+)[ -]PLACE GRID/.exec(m))) { kind = 'grid'; secs = Number(x[1]); }
  else return null;
  const reason = /\bCAR \d+ \([^)]+\)\s*-\s*(.+)$/.exec(m)?.[1] || '';
  return { car, kind, secs, reason, served: /PENALTY SERVED/.test(m), withdrawn: /WITHDRAWN|RESCINDED|REVOKED|CANCELLED/.test(m) };
}

// Every penalty given, with its status: messages [{ Utc, Message, Lap }] in order →
// [{ car, kind, secs, reason, status: 'pending' | 'served' | 'withdrawn', at, lap }].
export function penaltiesOf(messages) {
  const out = [];
  for (const msg of messages) {
    const p = parsePenalty(msg?.Message);
    if (!p) continue;
    if (p.served || p.withdrawn) {
      // Match the oldest open penalty of the same kind for that car, else any open one.
      const open = out.filter((o) => o.car === p.car && o.status === 'pending');
      const hit = open.find((o) => o.kind === p.kind && o.secs === p.secs) || open[0];
      if (hit) { hit.status = p.served ? 'served' : 'withdrawn'; hit.doneAt = msg.Utc; }
      continue;
    }
    out.push({ ...p, status: 'pending', at: msg.Utc, lap: msg.Lap });
  }
  return out;
}

// Car numbers a message names: "CAR 44 (HAM)", "CARS 4 (NOR), 81 (PIA) AND 1 (VER)".
export function carsIn(text) {
  const m = String(text || '').toUpperCase(), out = [];
  for (const x of m.matchAll(/\bCARS? ((?:\d+(?: \([^)]*\))?(?:, ?| AND | & )?)+)/g)) {
    for (const n of x[1].replace(/\([^)]*\)/g, '').match(/\d+/g) || []) if (!out.includes(n)) out.push(n);
  }
  return out;
}

// An incident the stewards look at: { stage: 'noted' | 'open' | 'later' | 'closed', cars } or null.
export function parseInvestigation(text) {
  const m = String(text || '').toUpperCase();
  const stage = /NO FURTHER (?:ACTION|INVESTIGATION)/.test(m) ? 'closed'
    : /WILL BE INVESTIGATED AFTER/.test(m) ? 'later'
      : /UNDER INVESTIGATION|WILL BE INVESTIGATED/.test(m) ? 'open'
        : /\bINCIDENT\b.*\bNOTED\b|\bNOTED\b.*\bINCIDENT\b/.test(m) ? 'noted' : null;
  return stage && { stage, cars: carsIn(m) };
}

// When the pit entry was closed: messages [{ Utc, Message }] → [[from, to], …] in ms, to = Infinity while it is.
export function pitClosures(messages) {
  const out = [];
  let from = null;
  for (const m of messages) {
    const x = /^PIT (?:LANE )?ENTRY (?:IS )?(CLOSED|OPEN)\b/.exec(String(m?.Message || '').toUpperCase().trim())?.[1];
    if (!x || !m.Utc) continue;
    const t = Date.parse(/Z$/.test(m.Utc) ? m.Utc : `${m.Utc}Z`);
    if (x === 'CLOSED') from ??= t; else if (from != null) { out.push([from, t]); from = null; }
  }
  if (from != null) out.push([from, Infinity]);
  return out;
}
