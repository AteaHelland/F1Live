// An error meant for whoever asked: the HTTP status, a sentence, and anything to go along with it.
export const fail = (status, message, extra) => Object.assign(new Error(message), { status, extra, expose: true });
