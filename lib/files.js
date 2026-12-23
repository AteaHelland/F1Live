// Small JSON files: written aside and swapped in, so a power cut leaves the old one or the new one,
// and a damaged one is put aside for someone to look at, never overwritten without a word.
import fs from 'node:fs/promises';
import path from 'node:path';

export async function saveJson(file, data, secret) {
  const tmp = `${file}.tmp`;
  if (secret) await fs.rm(tmp, { force: true }); // a mode only counts for a new file
  const f = await fs.open(tmp, 'w', secret ? 0o600 : 0o666);
  try { await f.writeFile(JSON.stringify(data)); await f.sync(); } finally { await f.close(); }
  await fs.rename(tmp, file);
}

// What is in the file, or null: when there is none, or when it's damaged (or `ok` says it isn't what
// it should be). Then it's kept as <file>.bad, readable by the server alone, and logged with `lost`,
// what that means. Throws when the file is there and can't be read at all.
export async function loadJson(file, { ok = () => true, log = () => {}, lost = '' } = {}) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    const d = JSON.parse(text);
    if (ok(d)) return d;
  } catch {}
  const name = path.basename(file);
  log(`${name} is damaged; kept as ${name}.bad${lost ? `. ${lost}` : ''}`);
  await fs.rename(file, `${file}.bad`).then(() => fs.chmod(`${file}.bad`, 0o600)).catch(() => {});
  return null;
}
