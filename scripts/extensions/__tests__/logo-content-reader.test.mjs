// The strict pass over the file of a declared logo (cinatra#8023): what it reads, what it refuses and
// with which sentence. The XML reading of jsdom is the judge: a text that the pass accepts is valid XML.
import { isUtf8 } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import * as content from "../../../packages/extensions/check/src/logo-content.mjs";
import { checkManifest } from "../lib/conformance-rules.mjs";
import { resolveDeclaredLogoInPackage } from "../lib/declared-logo.mjs";

const SVG = "http://www.w3.org/2000/svg";
const PATH = '<path d="M0 0h8v8z"/>';
const svg = (inner = PATH, attrs = "") => `<svg xmlns="${SVG}" viewBox="0 0 8 8"${attrs}>${inner}</svg>`;
const { window } = new JSDOM("");
/** Whether jsdom reads the text as XML whose root is an SVG element. */
const isSvg = (text) => {
  const root = new window.DOMParser().parseFromString(text, "image/svg+xml").documentElement;
  return root.localName === "svg" && root.namespaceURI === SVG && root.ownerDocument.getElementsByTagName("parsererror").length === 0;
};
const shown = (text) => content.sanitizeSvgToDataUri(text) !== null;
const problem = (text) => content.logoProblem?.(text);

const ACCEPTED = [
  ["an XML line with an encoding", `<?xml version="1.0" encoding="UTF-8"?>\n${svg()}`],
  ["an XML line in single quotes, with standalone", `<?xml version='1.0' encoding='utf-8' standalone='no' ?>${svg()}`],
  ["a comment before the document", `<!-- Generator: made up 28.0 -->\n${svg()}`],
  ["a comment after the document", `${svg()}\n<!-- end -->`],
  ["a comment with an equals sign", svg(`<!-- size = 24 -->${PATH}`)],
  ["a comment with a tag, a bare & and a backslash", svg(`<!-- <use> & C:\\logo was here -->${PATH}`)],
  ["a title with an equals sign", svg(`<title>Plan A = B</title>${PATH}`)],
  ["a title with a written &", svg(`<title>Salt &amp; Pepper</title>${PATH}`)],
  ["a title outside ASCII", svg(`<title>Étoile 星</title><g id="étoile">${PATH}</g>`)],
  ["single quotes, line ends and spaces in a tag", svg("<path\n  fill = '#123456'\n  d=\"M0 0h8v8z\"\n/>")],
  ["the declaration of the prefix that XML gives itself", svg(PATH, ' xmlns:xml="http://www.w3.org/XML/1998/namespace" xml:space="preserve"')],
  ["a prefix that starts like xml", svg(PATH, ' xmlns:xmlmade="http://made.example/up"')],
  ["the namespaces that drawing programs write", svg(PATH, ' xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:serif="http://www.serif.com/" xmlns:boxy="https://boxy-svg.com" xmlns:dtd="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns:made="http://made.example/a%20b"')],
  ["a label in plain words, which loads nothing", svg(PATH, ' aria-label="Paint (Pro) in C:\\art, see https://made.example"')],
  ["an end tag with a space", svg(`<g>${PATH}</g >`)],
];

/** Chromium draws no file that holds one of these for a prefix, although it is valid XML (tried by hand: no test here opens a browser). */
const NO_ADDRESS = ["made up", "http://made.example/ ", "http://é.example/", "http://made.example/{x}", "[x]", "a|b", "http://made.example/%zz", "http://made.example:port/", "a#b#c"];
const REFUSED = [
  ["a file that is cut off inside a tag", `<svg xmlns="${SVG}"><path d="M0 0h8v8z"`, "Line 1: the tag <path> is cut off"],
  ["a file that is cut off after a tag", `<svg xmlns="${SVG}">\n<g>${PATH}`, "Line 2: <g> has no end tag"],
  ["a missing end tag", svg(`<g>${PATH}`), "Line 1: </svg> stands where </g> belongs"],
  ["an end tag without a start", `${svg()}</g>`, "Line 1: </g> closes nothing"],
  ["a bare & in a title", svg("<title>Salt & Pepper</title>"), 'Line 1: write "&" as "&amp;"'],
  ["a bare & in an attribute", svg('<g id="a&b"/>'), 'Line 1: write "&" as "&amp;"'],
  ["an attribute twice", svg('<path fill="#000" d="M0 0" fill="#fff"/>'), 'Line 1: <path> has the attribute "fill" twice'],
  ["an attribute without quotes", svg('<path fill=red d="M0 0"/>'), "Line 1: the tag <path> is cut off or not written correctly"],
  ["two attributes without a space", svg('<path fill="red"d="M0 0"/>'), "Line 1: the tag <path> is cut off or not written correctly"],
  ["two documents", `${svg()}\n${svg()}`, "Line 2: a second <svg> element starts here. Keep one <svg> element"],
  ["text after the document", `${svg()}\nexport default`, "Line 2: text stands outside of <svg>"],
  ["a no-break space outside of the document", `${svg()}\u00a0<!-- made -->`, "Line 1: text stands outside of <svg>"],
  ["text before the document", `logo ${svg()}`, "Line 1: text stands outside of <svg>"],
  ["an element name outside ASCII", svg("<étoile/>"), "Line 1: a logo may not hold the element <étoile>"],
  ["an attribute name outside ASCII", svg('<g étiquette="x"/>'), 'Line 1: a logo may not hold the attribute "étiquette"'],
  ["the root in capitals", `<SVG xmlns="${SVG}">${PATH}</SVG>`, "Line 1: write <SVG> as <svg>"],
  ["an element in other letters", svg("<LinearGradient/>"), "Line 1: write <LinearGradient> as <linearGradient>"],
  ["an attribute in other letters", `<svg xmlns="${SVG}" viewbox="0 0 8 8">${PATH}</svg>`, 'Line 1: write the attribute "viewbox" as "viewBox"'],
  ["no xmlns", `<svg viewBox="0 0 8 8">${PATH}</svg>`, `Line 1: add xmlns="${SVG}" to <svg>`],
  ["another xmlns", `<svg xmlns="http://made.example/up">${PATH}</svg>`, `Line 1: xmlns has to be "${SVG}"`],
  ["another xmlns further in", svg('<g xmlns=""/>'), `Line 1: xmlns has to be "${SVG}"`],
  ["a prefix without an address", svg(PATH, ' xmlns:made=""'), 'Line 1: "xmlns:made" may not stand in a logo'],
  ["a prefix that XML keeps for itself", svg(PATH, ' xmlns:xml="http://made.example/up"'), 'Line 1: "xmlns:xml" may not stand in a logo'],
  ...[...NO_ADDRESS, "&ns_made;"].map((address) => [`a prefix with the address "${address}"`, svg(PATH, ` xmlns:made="${address}"`), '"xmlns:made" may not stand in a logo with this value. Remove it']),
  ["a stray end tag inside the document", svg(`<g>${PATH}</g></g>${PATH}`), "Line 1: </g> closes nothing. Remove it"],
  ["a stray end tag two levels down", svg("<g><g></path></g></g>"), "Line 1: </path> closes nothing. Remove it"],
  ["an element behind a root that closes itself", `<svg xmlns="${SVG}"/>\n${PATH}</svg>`, "Line 2: <path> stands outside of <svg>. Move it into <svg> or remove it"],
  ["a bare < before a digit", svg("<title>I <3 SVG</title>"), 'Line 1: write "<" as "&lt;"'],
  ["a bare < before a dash", svg("<title>a <- b</title>"), 'Line 1: write "<" as "&lt;"'],
  ["a sign without its semicolon", svg("<title>Salt &amp Pepper</title>"), 'Line 1: write "&amp" as "&amp;"'],
  ["an end tag that is cut off", `${svg().slice(0, -1)}`, "Line 1: an end tag is cut off or not written correctly. Write it as </svg>"],
  ["an end tag with a space at its start", svg(`<g>${PATH}</ g>`), "Line 1: an end tag is cut off or not written correctly. Write it as </g>"],
  ["elements with the prefix svg", `<svg:svg xmlns:svg="${SVG}"><svg:g/></svg:svg>`, "Line 1: write <svg:svg> as <svg>"],
  ["a fault further down in a value", svg('<g\n id="a\nb & c"/>'), 'Line 3: write "&" as "&amp;"'],
  ["the prefix xmlns", svg(PATH, ' xmlns:xmlns="http://made.example/up"'), 'Line 1: "xmlns:xmlns" may not stand in a logo'],
  ["the address of the prefix xml under another name", svg(PATH, ' xmlns:made="http://www.w3.org/XML/1998/namespace"'), 'Line 1: "xmlns:made" may not stand in a logo'],
  ["an address that XML keeps for itself", svg(PATH, ' xmlns:made="http://www.w3.org/2000/xmlns/"'), 'Line 1: "xmlns:made" may not stand in a logo'],
  ["another encoding", `<?xml version="1.0" encoding="ISO-8859-1"?>${svg()}`, "Line 1: the XML line has to be"],
  ["an XML line in capitals", `<?XML VERSION="1.0"?>${svg()}`, "Line 1: the XML line has to be"],
  ["an XML line with a word in capitals", `<?xml version="1.0" standalone="YES"?>${svg()}`, "Line 1: the XML line has to be"],
  ["an instruction inside", svg("<?made up?>"), 'Line 1: remove the instruction that starts with "<?"'],
  ["a comment without an end", svg("<!-- made"), 'Line 1: a comment has no end or holds "--"'],
  ["a comment with two dashes", svg("<!-- made -- up -->"), 'Line 1: a comment has no end or holds "--"'],
  ["a document type", `<!DOCTYPE svg>${svg()}`, 'Line 1: remove the part that starts with "<!"'],
  ["a part that is not read as markup", svg("<title><![CDATA[made]]></title>"), 'Line 1: remove the part that starts with "<!"'],
  ["a bare <", svg("<title>1 < 2</title>"), 'Line 1: write "<" as "&lt;"'],
  ["the end of a part in a text", svg("<title>a]]>b</title>"), 'Line 1: write "]]>" as "]]&gt;"'],
  ["a sign that XML does not know", svg("<title>a\u0001b</title>"), "Line 1: the file holds the character U+0001, which XML does not allow. Remove it."],
  ["a numbered character", svg("<title>&#65;</title>"), "Line 1: write the character itself instead of a reference"],
  ["a numbered & sign", svg("<title>A &#38; B</title>"), "for a sign of the markup &amp;, &lt;, &gt;, &quot; or &apos;"],
  ["a bare & behind a written one", svg("<title>A &amp; B & C</title>"), 'Line 1: write "&" as "&amp;"'],
  ["a bare & behind a written one in an attribute", svg('<g id="a &lt; b & c"/>'), 'Line 1: write "&" as "&amp;"'],
  ["a bare & before a named character", svg("<title>A & B&nbsp;C</title>"), 'Line 1: write "&" as "&amp;"'],
  ["a fault in a file with the line ends of an old Mac", svg("<title>a\rb\r\nc & d</title>"), 'Line 3: write "&" as "&amp;"'],
  ["a reference in written quotes", svg('<path fill="url(&quot;#g&quot;)"/>'), 'Line 1: write url(#id) without quotes in the attribute "fill"'],
  ["empty lines before a fault", `\n\n${svg("<title>a & b</title>")}`, 'Line 3: write "&" as "&amp;"'],
  ["a fault further down in a text", svg("<title>a\nb\nc & d</title>"), 'Line 3: write "&" as "&amp;"'],
  ["a closing part further down in a text", svg("<title>a\nb ]]> c</title>"), 'Line 2: write "]]>"'],
  ["a fault further down in a tag", svg('<path\n  d="M0 0"\n  onload="made()"/>'), 'Line 3: a logo may not hold the attribute "onload"'],
  ["a fault in an attribute further down in a tag", svg('<path\n  d="M0 0"\n  fill=red/>'), "Line 3: the tag <path> is cut off or not written correctly"],
  ["a bare < in an attribute", svg('<g id="a<b"/>'), 'with "<" in the value written as "&lt;"'],
  ["a named character", svg("<title>&nbsp;</title>"), "Line 1: write the character itself instead of a reference"],
  ["no element", "<!-- made -->", "The file holds no <svg> element"],
  ["an empty file", "", "The file holds no <svg> element"],
  ["another root", `<g xmlns="${SVG}">${PATH}</g>`, "Line 1: the first element has to be <svg>"],
];

/** For each sentence a broken text, and the text after the author did what the sentence says. */
const CURED = [
  ["is cut off or not written", svg("<path fill=red/>"), svg('<path fill="red"/>')],
  ['"<" in the value written as "&lt;"', svg('<g id="a<b"/>'), svg('<g id="a&lt;b"/>')],
  ["Add </svg>", `<svg xmlns="${SVG}"><g>${PATH}</g>`, `<svg xmlns="${SVG}"><g>${PATH}</g></svg>`],
  ['the tag ends with ">" or "/>"', svg('<path d="M0 0" / >'), svg('<path d="M0 0" />')],
  ["Write it as </g>", svg(`<g>${PATH}</ g>`), svg(`<g>${PATH}</g>`)],
  ["not written correctly. Remove it", `${svg()}</`, svg()],
  ["first element has to be <svg>", `<g xmlns="${SVG}">${PATH}</g>`, `<svg xmlns="${SVG}">${PATH}</svg>`],
  ["Move it into <svg>", `<svg xmlns="${SVG}"></svg>${PATH}`, svg(PATH)],
  ["saved as UTF-8. Save it as UTF-8", Buffer.from(svg(), "utf16le"), svg()],
  ["write </G> as </g>", svg("<g></G>"), svg("<g></g>")],
  ["write </SVG> as </svg>", svg().replace("</svg>", "</SVG>"), svg()],
  ["write </svg:g> as </g>", svg("<g></svg:g>"), svg("<g></g>")],
  ["or remove it", svg("<g></g></ g><g/>"), svg("<g></g><g/>")],
  ["otherwise remove the space after it", svg("< g></g>"), svg("<g></g>")],
  ["</g> closes nothing. Remove it", svg("<g></g></g><g/>"), svg("<g></g><g/>")],
  ["or &apos;", svg("<g aria-label='It&#39;s'/>"), svg("<g aria-label='It&apos;s'/>")],
  ['write "&lt" as "&lt;"', svg("<title>1 &lt 2</title>"), svg("<title>1 &lt; 2</title>")],
  ['write "<" as "&lt;"', svg("<title>I <3 SVG</title>"), svg("<title>I &lt;3 SVG</title>")],
  ["write <svg:g> as <g>, and its end tag too", svg("<svg:g></svg:g>"), svg("<g></g>")],
  ["Close each element before the one around it", svg(`<g>${PATH}`), svg(`<g>${PATH}</g>`)],
  ["closes nothing. Remove it", `${svg()}</g>`, svg()],
  ['write "&" as "&amp;"', svg("<title>A & B</title>"), svg("<title>A &amp; B</title>")],
  ["for a sign of the markup &amp;", svg("<title>&#65; &#38; B&nbsp;C</title>"), svg("<title>A &amp; B\u00a0C</title>")],
  ["twice. Keep one", svg('<path fill="#000" fill="#fff"/>'), svg('<path fill="#fff"/>')],
  ["Keep one <svg> element", `${svg()}${svg()}`, svg()],
  ["outside of <svg>. Remove it", `${svg()}made`, svg()],
  ["write <SVG> as <svg>, and its end tag too", `<SVG xmlns="${SVG}">${PATH}</SVG>`, svg(PATH)],
  ['write the attribute "viewbox" as "viewBox"', `<svg xmlns="${SVG}" viewbox="0 0 8 8"/>`, `<svg xmlns="${SVG}" viewBox="0 0 8 8"/>`],
  [`add xmlns="${SVG}" to <svg>`, "<svg/>", `<svg xmlns="${SVG}"/>`],
  [`xmlns has to be "${SVG}"`, svg('<g xmlns=""/>'), svg(`<g xmlns="${SVG}"/>`)],
  ["with this value. Remove it", svg(PATH, ' xmlns:made=""'), svg()],
  ['has to be <?xml version="1.0" encoding="UTF-8"?>', `<?xml version="1.1"?>${svg()}`, `<?xml version="1.0" encoding="UTF-8"?>${svg()}`],
  ['instruction that starts with "<?"', svg("<?made up?>"), svg("")],
  ["Correct or remove it", svg("<!-- a -- b -->"), svg("<!-- a b -->")],
  ['remove the part that starts with "<!"', `<!DOCTYPE svg>${svg()}`, svg()],
  ['write "<" as "&lt;"', svg("<title>1 < 2</title>"), svg("<title>1 &lt; 2</title>")],
  ['write "]]>" as "]]&gt;"', svg("<title>a]]>b</title>"), svg("<title>a]]&gt;b</title>")],
  ["which XML does not allow. Remove it", svg("<title>a\0b</title>"), svg("<title>ab</title>")],
  ["write url(#id) without quotes", svg('<path fill="url(&quot;#g&quot;)"/>'), svg('<path fill="url(#g)"/>')],
  ["Take it out", svg('<path class="see https://logo.example" d="M0 0"/>'), svg('<path class="see" d="M0 0"/>')],
  ["holds a backslash. Remove it", svg('<path fill="u\\72l(#g)"/>'), svg('<path fill="u72l(#g)"/>')],
  ["may not hold the element <script>. Remove it", svg("<script>made()</script>"), svg("")],
  ['may not hold the attribute "onload". Remove it', svg(PATH, ' onload="made()"'), svg()],
  ["Export the logo again as an SVG", "", svg()],
  ["Export the logo again as a smaller SVG", svg("x".repeat(content.MAX_LOGO_BYTES)), svg()],
];

/** Each is valid XML, so only the rule it names can refuse it. */
const HOSTILE = [
  ["a script", svg("<script>made()</script>"), "a logo may not hold the element <script>"],
  ["a style element", svg("<style>path{fill:red}</style>"), "a logo may not hold the element <style>"],
  ["a picture", svg('<image width="8"/>'), "a logo may not hold the element <image>"],
  ["an event handler", svg(PATH, ' onload="made()"'), 'a logo may not hold the attribute "onload"'],
  ["a link", svg('<path href="#a"/>'), 'a logo may not hold the attribute "href"'],
  ["an element with a prefix", svg("<made:path/>", ` xmlns:made="${SVG}"`), "a logo may not hold the element <made:path>"],
  ["a copy of another file", svg('<use xlink:href="https://logo.example/a#b"/>', ' xmlns:xlink="http://www.w3.org/1999/xlink"'), "a logo may not hold the element <use>"],
  ["an animation", svg('<animate attributeName="x"/>'), "a logo may not hold the element <animate>"],
  ["a filter that loads a picture", svg('<feImage width="8"/>'), "a logo may not hold the element <feImage>"],
  ["a style attribute", svg('<path style="fill:red"/>'), 'a logo may not hold the attribute "style"'],
  ["an attribute of the author's own", svg('<path data-x="1"/>'), 'a logo may not hold the attribute "data-x"'],
  ["another kind of address", svg('<path fill="foo://bar"/>'), 'the attribute "fill" holds an address or a function that a logo may not hold'],
  ["a mask from outside", svg('<path mask="url(https://logo.example/m.svg#m)"/>'), 'the attribute "mask" holds an address or a function that a logo may not hold'],
  ["an outside address", svg('<path fill="https://logo.example/a"/>'), 'the attribute "fill" holds an address or a function that a logo may not hold'],
  ["an outside file", svg('<path fill="url(other.svg#a)"/>'), 'the attribute "fill" holds an address or a function that a logo may not hold'],
  ["an outside file in written quotes", svg('<path fill="url(&quot;other.svg&quot;)"/>'), 'the attribute "fill" holds an address or a function that a logo may not hold'],
  ["a function that loads a picture", svg("<path fill=\"image-set('a')\"/>"), 'the attribute "fill" holds an address or a function that a logo may not hold'],
  ["a function of one browser", svg('<path fill="-webkit-canvas(made)"/>'), 'the attribute "fill" holds an address or a function that a logo may not hold'],
  ["a backslash", svg('<path fill="u\\72l(#g)"/>'), 'the attribute "fill" holds a backslash'],
];

describe("the strict pass", () => {
  it.each(ACCEPTED)("accepts %s and changes nothing but the white space around it", (_, text) => {
    expect(isSvg(text)).toBe(true);
    expect(content.sanitizeSvgToDataUri(`\uFEFF${text}\n`)).toBe(`data:image/svg+xml;base64,${Buffer.from(text).toString("base64")}`);
    expect(problem(text)).toBeNull();
  });

  it("only these refused cases are valid SVG: they are the limits of a logo, the others are broken files", () => {
    const allowed = REFUSED.filter(([, text]) => isSvg(text)).map(([what]) => what);
    expect(allowed).toEqual([
      "an element name outside ASCII", "an attribute name outside ASCII", "an element in other letters", "an attribute in other letters",
      "another xmlns further in", ...NO_ADDRESS.map((address) => `a prefix with the address "${address}"`), "elements with the prefix svg", "another encoding", "an instruction inside", "a document type", "a part that is not read as markup", "a numbered character", "a numbered & sign",
      "a reference in written quotes", "a fault further down in a tag",
    ]);
  });

  it.each(REFUSED)("refuses %s and says what to correct", (_, text, sentence) => {
    expect(shown(text)).toBe(false);
    expect(problem(text)).toContain(sentence);
  });

  it.each(HOSTILE)("refuses %s for that reason, in a valid file", (_, text, sentence) => {
    expect(isSvg(text)).toBe(true);
    expect(shown(text)).toBe(false);
    expect(problem(text)).toContain(sentence);
  });

  it.each(CURED)("doing what the sentence says cures the file: %s", (sentence, broken, cured) => {
    expect(problem(broken)).toContain(sentence);
    expect(problem(cured)).toBeNull();
    expect(isSvg(cured)).toBe(true);
  });

  it("each character that XML does not allow is named, with its line", () => {
    const codes = [...Array(32).keys()].filter((code) => ![9, 10, 13].includes(code)).concat(0xfffe, 0xffff);
    for (const code of codes) {
      const name = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
      expect(problem(svg(`<title>a\n${String.fromCharCode(code)}b</title>`)), name).toBe(`Line 2: the file holds the character ${name}, which XML does not allow. Remove it.`);
    }
    for (const code of [9, 10, 13, 0x7f, 0x85, 0xfffd]) expect(problem(svg(`<title>a${String.fromCharCode(code)}b</title>`)), String(code)).toBeNull();
  });

  it.each([[null], [undefined], [7]])("refuses %s, which is no file", (value) => expect(content.sanitizeSvgToDataUri(value)).toBeNull());

  it("the hint of the check carries the sentence and stays a hint", () => {
    const files = { "package.json": JSON.stringify({ name: "@example-org/made-up-connector", version: "0.1.0", cinatra: { kind: "connector", logo: "./logo.svg" } }), "logo.svg": svg("<title>Salt & Pepper</title>") };
    const { findings } = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) })));
    const [hint] = findings.filter((f) => f.rule === "manifest.logo-not-shown");
    expect(hint).toMatchObject({ file: "logo.svg", severity: "advisory" });
    expect(hint.detail).toContain('Line 1: write "&" as "&amp;"');
  });

  it("the error of the generator carries the sentence", () => {
    const dir = mkdtempSync(join(tmpdir(), "logo-content-reader-"));
    try {
      writeFileSync(join(dir, "logo.svg"), svg("<title>Salt & Pepper</title>"));
      expect(resolveDeclaredLogoInPackage(dir, "./logo.svg")).toEqual({ dataUri: null, error: expect.stringMatching(/REJECTED by the SVG sanitizer — Line 1: write "&" as "&amp;"\. It must be /) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the bytes of a file, on every road that reads them", () => {
  const PKG = { name: "@example-org/made-up-connector", version: "0.1.0", cinatra: { kind: "connector", logo: "./logo.svg" } };
  const titled = (...middle) => Buffer.concat([Buffer.from(`<svg xmlns="${SVG}"><title>a`), Buffer.from(middle), Buffer.from("b</title></svg>")]);
  const NOT_UTF8 = "The file is not saved as UTF-8. Save it as UTF-8.";
  const hintOf = (findings) => findings.find((f) => f.rule === "manifest.logo-not-shown")?.detail ?? null;
  /** What each road says of a logo with these bytes; null is a logo that is shown. */
  const roads = (bytes) => {
    const dir = mkdtempSync(join(tmpdir(), "logo-content-reader-"));
    try {
      writeFileSync(join(dir, "logo.svg"), bytes);
      writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
      return {
        list: hintOf(checkExtensionFiles([{ path: "package.json", bytes: Buffer.from(JSON.stringify(PKG)) }, { path: "logo.svg", bytes: new Uint8Array(bytes) }]).findings),
        folder: hintOf(checkManifest(dir, PKG, builtInRules())),
        host: resolveDeclaredLogoInPackage(dir, "./logo.svg").error,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.each([
    ["a lone byte", titled(0xff)],
    ["a letter saved as Latin-1", titled(0xe9)],
    ["a letter that is cut off", titled(0xc3)],
    ["a sign written too long", titled(0xc0, 0xa0)],
    ["half of a pair", titled(0xed, 0xa0, 0x80)],
    ["UTF-16", Buffer.from(`\uFEFF${svg()}`, "utf16le")],
    ["UTF-16 without a mark", Buffer.from(svg(), "utf16le")],
    ["UTF-16 in the other order, without a mark", Buffer.from(svg(), "utf16le").swap16()],
  ])("%s is not UTF-8: refused with that sentence", (_, bytes) => {
    const said = expect.stringContaining(NOT_UTF8);
    expect(roads(bytes)).toEqual({ list: said, folder: said, host: said });
  });

  it.each([
    ["letters outside ASCII", titled(...Buffer.from("é星😀"))],
    ["the replacement sign that an author wrote", titled(...Buffer.from("\uFFFD"))],
    ["a byte order mark", Buffer.from(`\uFEFF${svg()}`)],
  ])("%s: shown", (_, bytes) => expect(roads(bytes)).toEqual({ list: null, folder: null, host: null }));

  it("a character of UTF-8 that XML does not allow is no fault of the encoding", () => {
    const said = expect.stringContaining("Line 1: the file holds the character U+0000, which XML does not allow. Remove it.");
    expect(roads(titled(0))).toEqual({ list: said, folder: said, host: said });
  });

  it("the bytes of the picture are the bytes of the file", () => {
    const bytes = titled(...Buffer.from("é星\uFFFD"));
    expect(content.sanitizeSvgToDataUri(bytes)).toBe(`data:image/svg+xml;base64,${bytes.toString("base64")}`);
  });
});

describe("made-up texts, the same in every run", () => {
  /** Numbers from a fixed seed (mulberry32). */
  const numbers = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const maker = (seed) => {
    const next = numbers(seed);
    const below = (n) => Math.floor(next() * n);
    const pick = (list) => list[below(list.length)];
    return { below, pick };
  };
  const PIECES = ["<", ">", "/", "=", '"', "'", "&", "&amp;", "&#65;", "&lt;", " ", "\n", "\u00a0", "\u0001", "\uFFFE", "\\", "é", "-", "--", "<!--", "-->", "]]>", "<?", "?>", "<![CDATA[", "<g>", "</g>", "<g/>", "</svg>", ' id="a"', " id='b'", ' xmlns=""', ' xmlns:a="b"', " xmlns:a=''", ' xmlns:xml="b"', ' xmlns:1="b"', ' a:id="x"', "xml", ":", "1"];
  const BASES = [
    ...ACCEPTED.map(([, text]) => text),
    svg(`<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><g><path d="M0 0" fill="url(#g)"/></g>`, ' xmlns:made="http://made.example/up"'),
  ];

  it("whatever the pass accepts, jsdom reads as an SVG document", () => {
    const { below, pick } = maker(8023);
    let accepted = 0;
    let broken = 0;
    for (let n = 0; n < 6000; n++) {
      let text = pick(BASES);
      for (let changes = 1 + below(3); changes > 0; changes--) {
        const at = below(text.length + 1);
        const cut = below(3) === 0 ? 0 : below(3) === 0 ? below(12) : 1;
        text = text.slice(0, at) + (below(4) === 0 ? "" : pick(PIECES)) + text.slice(at + cut);
      }
      if (!shown(text)) {
        broken += isSvg(text.trim()) ? 0 : 1;
        continue;
      }
      accepted++;
      expect(isSvg(text.trim()), JSON.stringify(text)).toBe(true);
    }
    // Both sides have to be met often, or the test says nothing.
    expect(accepted).toBeGreaterThan(500);
    expect(broken).toBeGreaterThan(1000);
  });

  it("whatever bytes the pass accepts are UTF-8", () => {
    const { below } = maker(255);
    const good = Buffer.from(svg("<title>é星😀 plan</title>"));
    let accepted = 0;
    for (let n = 0; n < 3000; n++) {
      const bytes = Buffer.from(good);
      bytes[good.indexOf("é") + below(12)] = below(256);
      if (content.sanitizeSvgToDataUri(bytes) === null) continue;
      accepted++;
      expect(isUtf8(bytes), bytes.toString("hex")).toBe(true);
    }
    expect(accepted).toBeGreaterThan(100);
  });

  it("a document put together by the rules is accepted", () => {
    const { below, pick } = maker(328);
    const space = () => pick([" ", "\n", "\t", "  "]);
    const attributes = () => ["id", "fill", "class", "opacity"].filter(() => below(3) === 0).map((name) => space() + name + pick(["=", " = ", "=\n"]) + pick(['"a b"', "'x > y'", '"&amp;"', "'it is \"so\"'", '"url(#g)"', '""'])).join("");
    const comment = () => pick(["<!---->", "<!-- a = b -->", "<!-- <g> & -->", "<!-- - - -->"]);
    const inner = (depth) => Array.from({ length: below(4) }, () => {
      if (below(4) === 0) return comment();
      if (below(3) === 0) return pick(["a = b", " > ", "é &lt; &quot;", "\n"]);
      const name = pick(["g", "path", "linearGradient", "text", "clipPath"]);
      return depth === 0 || below(3) === 0 ? `<${name}${attributes()}${pick(["", " "])}/>` : `<${name}${attributes()}>${inner(depth - 1)}</${name}${pick(["", " "])}>`;
    }).join("");
    for (let n = 0; n < 1000; n++) {
      const text = `${pick(["", '<?xml version="1.0"?>', '<?xml version="1.0" encoding="utf-8"?>\n'])}${pick(["", comment()])}${svg(inner(3), attributes())}${pick(["", `\n${comment()}`])}`;
      expect(isSvg(text), JSON.stringify(text)).toBe(true);
      expect(problem(text), JSON.stringify(text)).toBeNull();
    }
  });
});
