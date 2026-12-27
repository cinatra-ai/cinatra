// Read shell words without expanding them. Keep the literal head, whether
// it ends the word, and the operand of a whole-word parameter default.
export function shellCommands(source, file) {
  const commands = [];
  const text = source.replaceAll("\r\n", "\n");
  let i = 0, line = 1;
  const at = token => text.startsWith(token, i);
  const take = () => {
    if (text[i] === "\n") line++;
    return text[i++];
  };
  function unclosed(what, start) {
    throw new SyntaxError(`${file}:${start}: unclosed ${what}`);
  }

  function word(end = "", start = line, { backtick = false, marker = false, quoted = false } = {}) {
    let head = "", complete = true, fallback, first;
    let quote = "", opened;
    while (i < text.length) {
      const c = text[i];
      if (!quote && (end ? c === end : /[\s;&|()<>]/.test(c) || (backtick && c === "`"))) break;
      if (c === quote || (quote === "$'" && c === "'")) {
        quote = "";
        i++;
        continue;
      }
      if (!quote && (c === '"' || (!quoted && (c === "'" || at("$'"))))) {
        opened = line;
        quote = at("$'") ? "$'" : c;
        i += quote.length;
        continue;
      }
      if (c === "\\" && quote !== "'" && i + 1 < text.length &&
          (quote !== '"' || /["\\$`\n]/.test(text[i + 1]))) {
        i++;
        if (at("\n")) { take(); continue; }
      } else if (!marker && (!quote || quote === '"') &&
          (c === "`" || (c === "$" && /[\w{(@*#?$!-]/.test(text[i + 1] ?? "")))) {
        const from = line;
        const alone = complete && !head;
        complete = false;
        fallback = undefined;
        if (at("$((")) {
          i++;
          arithmetic();
        } else if (at("$(") || c === "`") {
          i += c === "`" ? 1 : 2;
          read(c === "`" ? "`" : ")", from);
        } else if (at("${")) {
          i += 2;
          const prefix = /^(?:[A-Za-z_]\w*|\d+):-/.exec(text.slice(i));
          if (prefix) i += prefix[0].length;
          // Inside double quotes an apostrophe in a default is plain text.
          const inner = word("}", from, { quoted: quoted || quote === '"' });
          if (alone && prefix) fallback = inner;
        } else i += 2;
        continue;
      } else if (!quote && end === ")" && c === "(") {
        i++;
        word(")");
        continue;
      }
      if (!first && !/\s/.test(text[i])) first = line;
      if (complete) head += take();
      else { fallback = undefined; take(); }
    }
    if (quote) unclosed("quote", opened);
    if (end && take() !== end) unclosed("substitution", start);
    return { head, complete, fallback, line: first ?? start };
  }

  // Both pairs of parentheses belong to arithmetic. Shifts are ordinary text.
  function arithmetic() {
    i++;
    word(")");
  }

  // `list` reads the elements of an array: words of no command.
  function read(end = "", start = line, list = false) {
    let words = [], depth = 0, pattern = false;
    const nextWord = () => word("", line, { backtick: end === "`" });
    const docs = [];
    function flush() {
      if (words.length && !pattern && !list) commands.push(words);
      words = [];
    }
    function blanks() {
      while (/[ \t]/.test(text[i]) || at("\\\n")) {
        if (at("\\")) i++;
        take();
      }
    }
    while (i < text.length) {
      blanks();
      if (i >= text.length) break;
      // File descriptors and the ampersand in &> belong to the redirect.
      const redirect = /^(?:\d+(?=[<>])|&(?=>))/.exec(text.slice(i));
      if (redirect) i += redirect[0].length;
      if (at("#")) {
        while (i < text.length && !at("\n")) i++;
      } else if (pattern && at(")")) {
        flush();
        pattern = false;
        i++;
      } else if (end && at(end) && (end === "`" || !depth)) {
        if (docs.length) unclosed("here-document", docs[0].line);
        flush();
        i++;
        return;
      } else if (at(";;")) {
        flush();
        pattern = true;
        i += 2;
      } else if (at("((")) {
        arithmetic();
      } else if (/[\s;&|()]/.test(text[i])) {
        flush();
        const op = take();
        if (op === "(" && !pattern) depth++;
        if (op === ")" && depth) depth--;
        if (op !== "\n") continue;
        for (const doc of docs.splice(0)) {
          while (true) {
            if (i >= text.length) unclosed("here-document", doc.line);
            const begin = i;
            while (i < text.length && !at("\n")) i++;
            const row = text.slice(begin, i);
            if (at("\n")) take();
            if ((doc.strip ? row.replace(/^\t+/, "") : row) === doc.marker) break;
          }
        }
      } else if (at("<<") && !at("<<<")) {
        const strip = at("<<-"), from = line;
        i += strip ? 3 : 2;
        blanks();
        docs.push({ marker: word("", line, { marker: true }).head, strip, line: from });
      } else if (at("<(") || at(">(")) {
        i += 2;
        read(")");
      } else if (at("<") || at(">")) {
        i += at("<<<") ? 3 : at(">>") || at(">&") || at("<&") ? 2 : 1;
        blanks();
        if (!at("<(") && !at(">(")) nextWord();
      } else {
        const array = /^[A-Za-z_]\w*\+?=\(/.exec(text.slice(i));
        if (array) {
          i += array[0].length;
          read(")", line, true);
          continue;
        }
        const assignment = /^([A-Za-z_]\w*)=/.exec(text.slice(i));
        if (assignment) i += assignment[0].length;
        const value = nextWord();
        if (pattern && value.head === "esac") pattern = false;
        if (value.head === "in" && words.at(-2)?.head === "case") pattern = true;
        words.push({ ...value, name: assignment?.[1] });
      }
    }
    if (docs.length) unclosed("here-document", docs[0].line);
    if (end) unclosed("substitution", start);
    flush();
  }
  read();
  return commands;
}
