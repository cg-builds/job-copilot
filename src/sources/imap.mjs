// A small read-only IMAP client, enough to read job alert emails: log in, open a folder with
// EXAMINE (read-only, so nothing is marked as read, moved or deleted), search, fetch with BODY.PEEK
// and log out. It never sends, stores, copies or expunges anything.
import { connect as tlsConnect } from 'node:tls';

export class ImapError extends Error {
  constructor(message, kind = 'imap') {
    super(message);
    this.kind = kind;
  }
}

const quote = (text) => `"${String(text).replace(/(["\\])/g, '\\$1')}"`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const imapDate = (d) => `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;

// One complete response from the buffer: the lines up to and including the line that starts with
// `tag` (or the first line, for the greeting with tag null). Literals ({123} then 123 bytes) are kept
// as Buffers in `literals`. Returns null while the response is still incomplete.
export function readResponse(buf, tag) {
  let pos = 0;
  const lines = [];
  const literals = [];
  let current = '';
  while (true) {
    const end = buf.indexOf('\r\n', pos);
    if (end === -1) return null;
    current += buf.toString('latin1', pos, end);
    const lit = current.match(/\{(\d+)\}$/);
    if (lit) {
      const size = Number(lit[1]);
      if (buf.length < end + 2 + size) return null;
      literals.push(buf.subarray(end + 2, end + 2 + size));
      pos = end + 2 + size;
      continue;
    }
    lines.push(current);
    pos = end + 2;
    if (tag === null || current.startsWith(`${tag} `)) return { lines, literals, status: current, rest: buf.subarray(pos) };
    current = '';
  }
}

// connect(host, port) returns a socket; tests pass a fake one.
export async function openImap({ host, port = 993, timeoutMs = 60000, connect = (h, p) => tlsConnect({ host: h, port: p, servername: h }) }) {
  const socket = connect(host, port);
  let buf = Buffer.alloc(0);
  let waiting = null;
  let failure = null;
  const check = () => {
    if (!waiting) return;
    if (failure) {
      const w = waiting;
      waiting = null;
      return w.reject(failure);
    }
    const res = readResponse(buf, waiting.tag);
    if (!res) return;
    buf = res.rest;
    const w = waiting;
    waiting = null;
    w.resolve(res);
  };
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    check();
  });
  socket.on('error', (err) => {
    failure = new ImapError(`Could not reach the mail server (${err.code ?? err.message}).`, 'network');
    check();
  });
  socket.on('close', () => {
    failure ??= new ImapError('The mail server closed the connection.', 'network');
    check();
  });

  const wait = (tag) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting = null;
        reject(new ImapError('The mail server did not answer in time.', 'timeout'));
      }, timeoutMs);
      waiting = {
        tag,
        resolve: (r) => (clearTimeout(timer), resolve(r)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      };
      check();
    });

  let n = 0;
  const command = async (text, { secret = false } = {}) => {
    const tag = `J${++n}`;
    socket.write(`${tag} ${text}\r\n`);
    const res = await wait(tag);
    const ok = res.status.slice(tag.length + 1);
    if (!ok.startsWith('OK')) {
      const why = secret ? 'the mail server refused the login' : ok;
      throw new ImapError(`IMAP: ${why}.`, secret ? 'login' : 'imap');
    }
    return res;
  };

  const greeting = await wait(null);
  if (!/^\* (OK|PREAUTH)/i.test(greeting.status)) throw new ImapError('The mail server did not greet as IMAP.', 'imap');

  return {
    login: (user, password) => command(`LOGIN ${quote(user)} ${quote(password)}`, { secret: true }),
    examine: (folder) => command(`EXAMINE ${quote(folder)}`),
    // UIDs of messages since `since` from any of the senders (IMAP FROM matches part of the address).
    search: async (senders, since) => {
      const from = senders.map((s) => `FROM ${quote(s)}`);
      const either = from.slice(1).reduce((acc, f) => `OR ${acc} ${f}`, from[0]);
      const res = await command(`UID SEARCH SINCE ${imapDate(since)} ${either}`);
      const line = res.lines.find((l) => l.startsWith('* SEARCH'));
      return line ? line.slice(8).trim().split(/\s+/).filter(Boolean).map(Number) : [];
    },
    // The raw messages, as Buffers, without setting the \Seen flag.
    fetch: async (uids) => (uids.length ? (await command(`UID FETCH ${uids.join(',')} (BODY.PEEK[])`)).literals : []),
    logout: async () => {
      try {
        socket.write(`J${++n} LOGOUT\r\n`);
      } finally {
        socket.end();
      }
    },
  };
}
