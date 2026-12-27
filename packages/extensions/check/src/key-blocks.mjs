// A private key block is what its format says: a first line, what stands
// between, and an end line. The two lines are found by a pattern of bounded
// length, and what stands between is read once, one character at a time.
//
// Read is a block whose lines stand as the format writes them, indented or with
// escaped line breaks. A block put together from several strings, with a sign
// before each line, with a backslash at the end of each line, or with spaces for
// its line breaks is not read. The types read are the plain one, RSA, DSA, EC,
// OPENSSH and ENCRYPTED; those of the first and the end line are not compared.

const MARKER = /-{5}(BEGIN|END) (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-{5}/g;

// The shortest private keys in use (Ed25519, X25519) have a body of 64.
const SHORTEST_BODY = 64;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Whether `text` from `start` to `end` is the body of a key: header lines
// (`Name: value`) first, then base64 as the platform writes it, of at least the
// length above. A line break or a slash written with one or two backslashes, as
// in a text inside another, is read as itself; a longer run is not read. A run
// of backslashes is held as one number, whatever its length.
export function isKeyBody(text, start = 0, end = text.length) {
  let run = 0;
  // The body so far. Until its first line, a line with a colon is a header line
  // and is forgotten when it ends.
  let length = 0, padding = 0, last = 0, bad = false, headers = true;
  // Of the current line.
  let used = false, gap = false, colon = false;

  const endLine = () => {
    if (used) {
      if (headers && colon) length = padding = 0, bad = false;
      else headers = false;
    }
    used = gap = colon = false;
  };
  const take = (character) => {
    // White space inside a line is no part of base64.
    if (gap) bad = true;
    used = true;
    length++;
    if (character === "=") {
      padding++;
      return;
    }
    if (character === ":") colon = true;
    const value = ALPHABET.indexOf(character);
    if (value < 0 || padding) bad = true;
    last = value;
  };

  for (let i = start; i < end; i++) {
    const character = text.charAt(i);
    if (character === "\\") {
      run++;
      continue;
    }
    if (run) {
      const short = run <= 2;
      run = 0;
      if (short && (character === "r" || character === "n")) {
        endLine();
        continue;
      }
      // A backslash that stays is no part of base64; before a slash it is read
      // as nothing.
      if (!(short && character === "/")) bad = used = true;
    }
    if (character === "\n" || character === "\r") endLine();
    else if (/\s/.test(character)) gap = used;
    else take(character);
  }
  if (run) bad = used = true;
  endLine();
  // The bits under the padding are zero in base64 as the platform writes it.
  const unused = padding === 2 ? 15 : padding === 1 ? 3 : 0;
  return !bad && length >= SHORTEST_BODY && length % 4 === 0 && padding <= 2 && (last & unused) === 0;
}

// The lines of `content` on which a private key block begins, each named once.
export function keyBlockLines(content) {
  const lines = [];
  let open = null;
  let at = 0;
  let line = 1;
  for (const marker of content.matchAll(MARKER)) {
    if (marker[1] === "BEGIN") {
      open = marker;
      continue;
    }
    if (open && isKeyBody(content, open.index + open[0].length, marker.index)) {
      for (; at < open.index; at++) if (content[at] === "\n") line++;
      if (lines.at(-1) !== line) lines.push(line);
    }
    open = null;
  }
  return lines;
}
