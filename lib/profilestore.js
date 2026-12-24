// The dashboard profiles, shared by every device: the built-in ones (only what was changed about
// them is kept) and people's own. One file, written aside and swapped in, one write at a time.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { BASES, MAX_PROFILES, builtinProfile, isBuiltin, sameSetup, validateProfile } from '../public/profiles.js';
import { fail } from './errors.js';

const OWN_ID = /^p-[0-9a-f]{12}$/;

export class ProfileStore {
  constructor({ file, onChange = () => {}, log = () => {} }) {
    Object.assign(this, { file, onChange, log });
    this.rev = 1;
    this.saved = new Map(); // id → { name, base, layout, options }
    this.turn = Promise.resolve();
  }

  async load() {
    let text;
    try { text = await fs.readFile(this.file, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') return this; // nothing saved yet
      // Left where it is, so that it's back once it can be read; the first change moves it aside.
      this.aside = true;
      this.log(`profiles.json is there but can't be read (${e.code || e.message}); starting with the built-in ones. It is kept, as profiles.json.bad once a profile is changed`);
      return this;
    }
    try {
      const d = JSON.parse(text);
      if (!Array.isArray(d?.profiles)) throw new Error('no profiles in it');
      this.rev = Number.isInteger(d.rev) && d.rev > 0 ? d.rev : 1;
      for (const p of d.profiles) {
        const v = validateProfile(p);
        if (v.ok && typeof p.id === 'string' && (isBuiltin(p.id) || OWN_ID.test(p.id)) && this.saved.size < MAX_PROFILES) this.saved.set(p.id, { ...v.profile, ...(isBuiltin(p.id) ? { base: p.id } : {}) });
      }
    } catch (e) {
      // Kept beside it rather than written over: someone may want to have a look.
      this.log(`profiles can't be read (${e.message}); starting with the built-in ones, the old file is kept as profiles.json.bad`);
      await fs.rename(this.file, `${this.file}.bad`).catch(() => {});
    }
    return this;
  }

  get(id) {
    if (typeof id !== 'string') return null;
    const s = this.saved.get(id);
    if (isBuiltin(id)) return s ? { ...builtinProfile(id), ...s, id, builtin: true, changed: true } : builtinProfile(id);
    return s ? { id, builtin: false, changed: false, ...s } : null;
  }
  list() { return { rev: this.rev, profiles: [...BASES, ...[...this.saved.keys()].filter((id) => !isBuiltin(id))].map((id) => this.get(id)) }; }

  // One change at a time, on disk before anyone hears of it.
  change(fn) {
    const run = this.turn.then(async () => {
      const before = new Map(this.saved), out = fn();
      this.rev++;
      try { await this.write(); }
      catch (e) {
        this.saved = before; this.rev--;
        this.log('profiles not saved:', e.message);
        throw fail(503, 'The profile couldn\'t be saved on the server.');
      }
      this.onChange(this.rev);
      return { rev: this.rev, ...out() };
    });
    this.turn = run.catch(() => {});
    return run;
  }
  async write() {
    if (this.aside) { await fs.rename(this.file, `${this.file}.bad`); this.aside = false; }
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify({ rev: this.rev, profiles: [...this.saved].map(([id, p]) => ({ id, ...p })) }));
    await fs.rename(`${this.file}.tmp`, this.file);
  }
  flush() { return this.turn; }

  check(input) {
    const v = validateProfile(input);
    if (!v.ok) throw fail(400, v.error);
    return v;
  }
  current(id, rev) {
    const p = this.get(id);
    if (!p) throw fail(404, 'This profile isn\'t here (any more).');
    if (!Number.isInteger(rev)) throw fail(400, '"rev" must be the number the profiles came with.');
    if (rev !== this.rev) throw fail(409, 'The profiles were changed on another device meanwhile.', { rev: this.rev, profile: p });
    return p;
  }

  create(input) {
    const { profile, notes } = this.check(input);
    return this.change(() => {
      if (this.list().profiles.length >= MAX_PROFILES) throw fail(409, `There are ${MAX_PROFILES} profiles already. Remove one first.`);
      const id = `p-${crypto.randomBytes(6).toString('hex')}`;
      this.saved.set(id, profile);
      return () => ({ profile: this.get(id), notes });
    });
  }

  update(id, rev, input) {
    const { profile, notes } = this.check(input);
    return this.change(() => {
      this.current(id, rev);
      if (isBuiltin(id)) {
        profile.base = id;
        const def = builtinProfile(id);
        if (sameSetup(profile, def) && profile.name === def.name) this.saved.delete(id); else this.saved.set(id, profile);
      } else this.saved.set(id, profile);
      return () => ({ profile: this.get(id), notes });
    });
  }

  // A built-in profile goes back to how it came; one of your own is gone.
  remove(id, rev) {
    return this.change(() => {
      this.current(id, rev);
      this.saved.delete(id);
      return () => ({ profile: this.get(id) });
    });
  }
}
