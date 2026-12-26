// The pixel value of a compiled radius of the theme under the retro pack.
//
// Each step of the radius scale holds two terms (packages/design/src/theme.css):
// the stock shadcn term and the retro term, and `--retro-radius-scale` selects
// one. The retro stylesheet sets the value 1 on the retro root, so a test that
// reads a retro palette resolves the scale with 1. The expression holds
// lengths in px or rem, the operators + - * and parentheses, and nothing else.

/** Resolves a compiled `border-radius` value for one retro palette. */
export function retroRadiusPx(compiled: string, paletteRadiusPx: number): number {
  const text = compiled
    .replaceAll("var(--radius)", `${paletteRadiusPx}px`)
    .replaceAll("var(--retro-radius-scale, 0)", "1")
    .replace(/calc\(/g, "(");
  const tokens = text.match(/[\d.]+(?:px|rem)?|[-+*()]/g) ?? [];
  if (tokens.join("") !== text.replace(/\s+/g, "")) throw new Error(`Unsupported compiled radius: ${compiled}`);
  let at = 0;
  const factor = (): number => {
    const token = tokens[at++];
    if (token === "(") {
      const inner = sum();
      if (tokens[at++] !== ")") throw new Error(`Unsupported compiled radius: ${compiled}`);
      return inner;
    }
    const length = /^([\d.]+)(px|rem)?$/.exec(token ?? "");
    if (!length) throw new Error(`Unsupported compiled radius: ${compiled}`);
    return Number(length[1]) * (length[2] === "rem" ? 16 : 1);
  };
  const product = (): number => {
    let value = factor();
    while (tokens[at] === "*") {
      at += 1;
      value *= factor();
    }
    return value;
  };
  const sum = (): number => {
    let value = product();
    while (tokens[at] === "+" || tokens[at] === "-") {
      const sign = tokens[at++] === "+" ? 1 : -1;
      value += sign * product();
    }
    return value;
  };
  const value = sum();
  if (at !== tokens.length) throw new Error(`Unsupported compiled radius: ${compiled}`);
  return value;
}
