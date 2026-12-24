// An error meant for whoever asked: the HTTP status, a sentence, and anything to go along with it.
export const fail = (status, message, extra) => Object.assign(new Error(message), { status, extra, expose: true });

// What of an error may go into an answer. Our own sentences are plain Errors; what the system, the
// network or a parser throws can hold a path, an address or a piece of a file: `usual` is said instead.
const TELLS = /(?:^|[\s'"(])\/[\w.@-]+\/|[a-z]:\\|\w:\/\//i;
export function plain(e, usual) {
  const own = e?.expose || (e?.constructor === Error && e.errno === undefined && !e.syscall && !e.path);
  return own && e.message && !TELLS.test(e.message) ? e.message : usual;
}

// What went wrong, for the log: the code, the file if it's known, and what was said, on one line. Not a piece
// of a file, as a parser quotes it, nor what an address carries besides the host and path.
export function causeOf(e) {
  const said = e instanceof SyntaxError ? 'damaged, not valid JSON' : String(e?.message || e || 'no reason given'), code = e?.cause?.code || e?.code || e?.cause?.message;
  const line = `${said}${code && !said.includes(code) ? ` (${code})` : ''}${e?.file ? `, ${e.file}` : ''}`;
  return line.replace(/(\w:\/\/)[^\s/@]*@/g, '$1').replace(/(\w:\/\/[^\s?#]*)[?#]\S*/g, '$1').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 300);
}

// A log for what can go wrong with every request or every minute: the same line at most once an hour.
export function seldom(log, { every = 3600000, now = Date.now } = {}) {
  const said = new Map();
  return (line) => {
    const t = now();
    if (t - (said.get(line) ?? -Infinity) < every) return;
    said.delete(line); said.set(line, t);
    if (said.size > 200) said.delete(said.keys().next().value);
    log(line);
  };
}
