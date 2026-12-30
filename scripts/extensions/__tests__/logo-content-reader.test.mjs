// The strict pass over the file of a declared logo (cinatra#8023): what it reads, what it refuses and
// with which sentence. The XML reading of jsdom is the judge: a text that the pass accepts is valid XML, once the white space around it is cut.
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
/** A text as the host reads it: without one byte order mark and the white space of XML around it. */
const document = (text) => text.replace(/^\uFEFF?[ \t\r\n]*/, "").replace(/[ \t\r\n]*$/, "");
const UNREADABLE = "The file is not text in UTF-8, or it holds a character that XML does not allow.";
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
  ["a prefix that starts like xml", svg(PATH, ' xmlns:xmlmade="http://www.w3.org/1999/xlink"')],
  ["the namespaces that drawing programs write", svg(PATH, ' xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:serif="http://www.serif.com/" xmlns:boxy="https://boxy-svg.com" xmlns:dtd="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"')],
  ["a label in plain words, which loads nothing", svg(PATH, ' aria-label="Paint (Pro) in C:\\art, see https://made.example"')],
  ["names of layers, which load nothing", svg(`<g id="Image (1)" class="paint (a) -webkit- C:\\art://x">${PATH}</g>`)],
  ["the xmlns once more further in", svg(`<g xmlns="${SVG}"/>`)],
  ["an end tag with a space", svg(`<g>${PATH}</g >`)],
];

/** The addresses of a second namespace that a logo may declare, each letter for letter. */
const ADDRESSES = [
  "http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink", "http://www.w3.org/1999/02/22-rdf-syntax-ns#", "http://purl.org/dc/elements/1.1/", "http://creativecommons.org/ns#", "http://web.resource.org/cc/",
  "http://www.inkscape.org/namespaces/inkscape", "http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd", "http://inkscape.sourceforge.net/DTD/sodipodi-0.dtd", "http://www.serif.com/", "http://www.bohemiancoding.com/sketch/ns",
  "https://boxy-svg.com", "http://www.figma.com/figma/ns", "http://ns.adobe.com/AdobeIllustrator/10.0/", "http://ns.adobe.com/AdobeSVGViewerExtensions/3.0/", "http://ns.adobe.com/Extensibility/1.0/", "http://ns.adobe.com/Graphs/1.0/",
];
/** Every other address is refused, whether it is a valid one or not. */
const OTHER_ADDRESSES = ["made up", "http://made.example/up", "https://made.example:0000000080/", "urn:made:up", "http://www.w3.org/1999/XLINK", "http://www.w3.org/1999/xlink ", "http://www.w3.org/1999/xlink#"];
/** Values that main showed or refused by their form; now only the known signs and functions may stand. */
const VALUES = [
  'fill="#2874d7"', 'fill="none"', 'fill="currentColor"', 'fill="rgb(1, 2, 3)"', 'fill="rgba(1,2,3,.5)"', 'fill="hsl(120 100% 50% / .5)"', 'fill="url(#g)"', "fill=\"url('#g')\"", "fill='url(\"#g\")'", 'fill="url( #g ) none"', 'fill="url(#paint0_linear_1:2)"', 'mask="url(#étoile-1.2)"',
  'transform="translate(1 -2) scale(1.5,2) rotate(45 4 4)"', 'transform="matrix(1e-3 0 0 1 +2 -.5)"', 'transform="skewX(3)\n skewY(4)"', 'd="M0 0h8v8zM1.5-2e3,.5"', 'points="0,0 1,1"', 'stroke-dasharray="4 2%"', 'preserveAspectRatio="xMidYMid meet"', 'width="100%"',
];
const OTHER_VALUES = [
  'fill="var(--made)"', 'fill="URL(#g"', 'fill="url(#g))"', 'fill="url()"', 'fill="url(#a b)"', 'fill="url(#a)url(b)"', 'fill="rgb(url(#a))"', 'fill="rgb(1:2)"', 'fill="made:up"', 'fill="//made"', 'fill="a@b"', 'fill="{}"', 'fill="!important"', 'fill="paint(made)"', 'fill="made-url(#a)"', 'fill="xrgb(1)"', 'fill="*"', 'role="a|b"', 'fill="\u00a0"',
];
const REFUSED = [
  ["a file that is cut off inside a tag", `<svg xmlns="${SVG}"><path d="M0 0h8v8z"`, "Line 1: the tag <path> is not written correctly"],
  ["a file that is cut off after a tag", `<svg xmlns="${SVG}">\n<g>${PATH}`, "Line 2: <g> has no end tag"],
  ["a missing end tag", svg(`<g>${PATH}`), "Line 1: </svg> is not the end of the last open element"],
  ["an end tag without a start", `${svg()}</g>`, "Line 1: </g> is not the end of the last open element"],
  ["a bare & in a title", svg("<title>Salt & Pepper</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a bare & in an attribute", svg('<g id="a&b"/>'), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["an attribute twice", svg('<path fill="#000" d="M0 0" fill="#fff"/>'), 'Line 1: <path> has the attribute "fill" twice'],
  ["an attribute without quotes", svg('<path fill=red d="M0 0"/>'), "Line 1: the tag <path> is not written correctly"],
  ["two attributes without a space", svg('<path fill="red"d="M0 0"/>'), "Line 1: the tag <path> is not written correctly"],
  ["two documents", `${svg()}\n${svg()}`, "Line 2: <svg> stands outside of the first element"],
  ["text after the document", `${svg()}\nexport default`, "Line 2: text stands outside of <svg>"],
  ["a no-break space outside of the document", `${svg()}\u00a0<!-- made -->`, "Line 1: text stands outside of <svg>"],
  ["a no-break space at the end", `${svg()}\u00a0`, "Line 1: text stands outside of <svg>"],
  ["a line separator before the document", `\u2028${svg()}`, "Line 1: text stands outside of <svg>"],
  ["two byte order marks", `\uFEFF\uFEFF${svg()}`, "Line 1: text stands outside of <svg>"],
  ["text before the document", `logo ${svg()}`, "Line 1: text stands outside of <svg>"],
  ["an element name outside ASCII", svg("<étoile/>"), "Line 1: a logo may not hold the element <étoile>"],
  ["an attribute name outside ASCII", svg('<g étiquette="x"/>'), 'Line 1: a logo may not hold the attribute "étiquette"'],
  ["the root in capitals", `<SVG xmlns="${SVG}">${PATH}</SVG>`, "Line 1: a logo may not hold the element <SVG>"],
  ["an element in other letters", svg("<LinearGradient/>"), "Line 1: a logo may not hold the element <LinearGradient>"],
  ["an attribute in other letters", `<svg xmlns="${SVG}" viewbox="0 0 8 8">${PATH}</svg>`, 'Line 1: a logo may not hold the attribute "viewbox"'],
  ["no xmlns", `<svg viewBox="0 0 8 8">${PATH}</svg>`, `Line 1: an xmlns is missing or is not "${SVG}"`],
  ["another xmlns", `<svg xmlns="http://made.example/up">${PATH}</svg>`, `Line 1: an xmlns is missing or is not "${SVG}"`],
  ["another xmlns further in", svg('<g xmlns=""/>'), `Line 1: an xmlns is missing or is not "${SVG}"`],
  ["a prefix without an address", svg(PATH, ' xmlns:made=""'), 'Line 1: "xmlns:made" may not stand in a logo'],
  ["a prefix that XML keeps for itself", svg(PATH, ' xmlns:xml="http://made.example/up"'), 'Line 1: "xmlns:xml" may not stand in a logo with this value.'],
  ...OTHER_ADDRESSES.map((address) => [`a prefix with the address "${address}"`, svg(PATH, ` xmlns:made="${address}"`), '"xmlns:made" may not stand in a logo with this value']),
  ["a stray end tag inside the document", svg(`<g>${PATH}</g></g>${PATH}`), "Line 1: </g> is not the end of the last open element"],
  ["a stray end tag two levels down", svg("<g><g></path></g></g>"), "Line 1: </path> is not the end of the last open element"],
  ["an element behind a root that closes itself", `<svg xmlns="${SVG}"/>\n${PATH}</svg>`, "Line 2: <path> stands outside of the first element"],
  ["a bare < before a digit", svg("<title>I <3 SVG</title>"), 'Line 1: a "<" starts no tag'],
  ["a bare < before a dash", svg("<title>a <- b</title>"), 'Line 1: a "<" starts no tag'],
  ["a sign without its semicolon", svg("<title>Salt &amp Pepper</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["an end tag that is cut off", `${svg().slice(0, -1)}`, "Line 1: an end tag is not written correctly"],
  ["an end tag with a space at its start", svg(`<g>${PATH}</ g>`), "Line 1: an end tag is not written correctly"],
  ["elements with the prefix svg", `<svg:svg xmlns:svg="${SVG}"><svg:g/></svg:svg>`, "Line 1: a logo may not hold the element <svg:svg>"],
  ["a fault further down in a value", svg('<g\n id="a\nb & c"/>'), 'Line 3: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a prefix with two colons", svg(PATH, ' xmlns:a:b="http://www.w3.org/1999/xlink"'), 'Line 1: "xmlns:a:b" may not stand in a logo.'],
  ["the prefix xmlns", svg(PATH, ' xmlns:xmlns="http://www.w3.org/1999/xlink"'), 'Line 1: "xmlns:xmlns" may not stand in a logo.'],
  ["the address of the prefix xml under another name", svg(PATH, ' xmlns:made="http://www.w3.org/XML/1998/namespace"'), 'Line 1: "xmlns:made" may not stand in a logo'],
  ["an address that XML keeps for itself", svg(PATH, ' xmlns:made="http://www.w3.org/2000/xmlns/"'), 'Line 1: "xmlns:made" may not stand in a logo'],
  ["another encoding", `<?xml version="1.0" encoding="ISO-8859-1"?>${svg()}`, "Line 1: the XML line is not one for XML 1.0 in UTF-8"],
  ["an XML line in capitals", `<?XML VERSION="1.0"?>${svg()}`, "Line 1: the XML line is not one for XML 1.0 in UTF-8"],
  ["an XML line with a word in capitals", `<?xml version="1.0" standalone="YES"?>${svg()}`, "Line 1: the XML line is not one for XML 1.0 in UTF-8"],
  ["an instruction inside", svg("<?made up?>"), 'Line 1: a part that starts with "<!" or "<?" may stand in a logo only as a comment'],
  ["a comment without an end", svg("<!-- made"), "Line 1: a comment is not written correctly"],
  ["a comment with two dashes", svg("<!-- made -- up -->"), "Line 1: a comment is not written correctly"],
  ["a document type", `<!DOCTYPE svg>${svg()}`, 'Line 1: a part that starts with "<!" or "<?" may stand in a logo only as a comment'],
  ["a part that is not read as markup", svg("<title><![CDATA[made]]></title>"), 'Line 1: a part that starts with "<!" or "<?" may stand in a logo only as a comment'],
  ["a bare <", svg("<title>1 < 2</title>"), 'Line 1: a "<" starts no tag'],
  ["the end of a part in a text", svg("<title>a]]>b</title>"), 'Line 1: a text holds "]]>"'],
  ["a numbered character", svg("<title>&#65;</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a numbered & sign", svg("<title>A &#38; B</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a bare & behind a written one", svg("<title>A &amp; B & C</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a bare & behind a written one in an attribute", svg('<g id="a &lt; b & c"/>'), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a bare & before a named character", svg("<title>A & B&nbsp;C</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a fault in a file with the line ends of an old Mac", svg("<title>a\rb\r\nc & d</title>"), 'Line 3: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a reference in written quotes", svg('<path fill="url(&quot;#g&quot;)"/>'), 'Line 1: the attribute "fill" holds a value that a logo may not hold'],
  ["empty lines before a text that stands first", `\n\nlogo ${svg()}`, "Line 3: text stands outside of <svg>"],
  ["empty lines before a fault", `\n\n${svg("<title>a & b</title>")}`, 'Line 3: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a fault further down in a text", svg("<title>a\nb\nc & d</title>"), 'Line 3: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["a closing part further down in a text", svg("<title>a\nb ]]> c</title>"), 'Line 2: a text holds "]]>"'],
  ["a fault further down in a tag", svg('<path\n  d="M0 0"\n  onload="made()"/>'), 'Line 3: a logo may not hold the attribute "onload"'],
  ["a fault in an attribute further down in a tag", svg('<path\n  d="M0 0"\n  fill=red/>'), "Line 3: the tag <path> is not written correctly"],
  ["a no-break space in a tag at the end of a line", svg('<path\u00a0\n\n fill="red"/>'), "Line 1: the tag <path> is not written correctly"],
  ["a bare & in a label", svg('<g aria-label="a & b"/>'), 'Line 1: an "&" starts none of'],
  ["a bare < in an attribute", svg('<g id="a<b"/>'), "Line 1: the tag <g> is not written correctly"],
  ["a written & in capitals", svg("<title>a &AMP; b</title>"), 'Line 1: an "&" starts none of'],
  ["a written & in capitals in the address of a prefix", svg(PATH, ' xmlns:made="urn:a&AMP;b"'), 'Line 1: an "&" starts none of'],
  ["a bare & in an address that starts on its own line", svg(PATH, '\n xmlns:made=\n"urn:a&b"'), 'Line 3: an "&" starts none of'],
  ["a named character", svg("<title>&nbsp;</title>"), 'Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;'],
  ["no element", "<!-- made -->", "The file holds no <svg> element"],
  ["an empty file", "", "The file holds no <svg> element"],
  ["another root", `<g xmlns="${SVG}">${PATH}</g>`, "Line 1: the first element is not <svg>"],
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
  ["another kind of address", svg('<path fill="foo://bar"/>'), 'the attribute "fill" holds a value that a logo may not hold'],
  ["a mask from outside", svg('<path mask="url(https://logo.example/m.svg#m)"/>'), 'the attribute "mask" holds a value that a logo may not hold'],
  ["an outside address", svg('<path fill="https://logo.example/a"/>'), 'the attribute "fill" holds a value that a logo may not hold'],
  ["an outside file", svg('<path fill="url(other.svg#a)"/>'), 'the attribute "fill" holds a value that a logo may not hold'],
  ["an outside file in written quotes", svg('<path fill="url(&quot;other.svg&quot;)"/>'), 'the attribute "fill" holds a value that a logo may not hold'],
  ["a function that loads a picture", svg("<path fill=\"image-set('a')\"/>"), 'the attribute "fill" holds a value that a logo may not hold'],
  ["a function of one browser", svg('<path fill="-webkit-canvas(made)"/>'), 'the attribute "fill" holds a value that a logo may not hold'],
  ["a backslash", svg('<path fill="u\\72l(#g)"/>'), 'the attribute "fill" holds a value that a logo may not hold'],
];

const REFERENCES = "A logo may refer to at most 200 other parts, counted at each place that needs them.";
const uses = (count, attribute = 'fill="url(#a)"') => `<path ${attribute}/>`.repeat(count);
/** A part that names `inner` others, named itself at `outer` places: inner + outer * (1 + inner) references. */
const twoSteps = (inner, outer, part = "mask", attribute = 'mask="url(#a)"') => [`<${part} id="a"><g>${uses(inner, 'stroke="url(#b)"')}</g></${part}>`, uses(outer, attribute)];
const levels = (count) => svg("<g>".repeat(count - 1) + "</g>".repeat(count - 1));

describe("how much a logo may hold", () => {
  it.each([
    ["200 references", svg(uses(200))],
    ["200 references with those of a named part counted at each place", svg(twoSteps(2, 66).join(""))],
    ["parts that nothing names more than once", svg(`<g id="a">${uses(150, 'mask="url(#b)"')}</g>`)],
    ["a reference written in a name, which refers to nothing", svg(uses(201, 'class="url(#a)"'))],
    ["32 levels of elements", levels(32)],
    ["many elements beside each other", svg(uses(300, 'd="M0 0"'))],
  ])("accepts %s", (_, text) => {
    expect(isSvg(text)).toBe(true);
    expect(problem(text)).toBeNull();
  });

  it.each([
    ...["fill", "stroke", "mask", "clip-path"].flatMap((name) => ["url(#a)", "url('#a')", "url( #a )", "url(#a) none"].map((value) => [`201 references in ${name}, written ${value}`, svg(uses(201, `${name}="${value}"`))])),
    ["201 references in two attributes", svg(uses(100, 'fill="url(#a)" stroke="url(#b)"') + uses(1))],
    ["two references in one value", svg(uses(101, 'fill="url(#a) url(#b)"'))],
    ["a mask that names others, counted at each place", svg(twoSteps(2, 67).join(""))],
    ["a clip path that names others, counted at each place", svg(twoSteps(2, 67, "clipPath", 'clip-path="url(#a)"').join(""))],
    ["the same with the part behind its places", svg(twoSteps(2, 67).reverse().join(""))],
    ["the same over three parts", svg(`${twoSteps(5, 5).join("")}<mask id="c">${uses(5, 'mask="url(#a)"')}</mask>${uses(6, 'mask="url(#c)"')}`)],
    ["the same with the reference on the part itself", svg(`<mask id="a" mask="url(#b)" fill="url(#c)"/>${uses(67, 'mask="url(#a)"')}`)],
    ["a part that refers to itself", svg('<mask id="a"><path mask="url(#a)"/></mask>')],
    ["two parts that refer to each other", svg('<mask id="a"><path mask="url(#b)"/></mask><mask id="b"><path mask="url(#a)"/></mask>')],
  ])("refuses more than 200 references: %s", (_, text) => {
    expect(isSvg(text)).toBe(true);
    expect(shown(text)).toBe(false);
    expect(problem(text)).toBe(REFERENCES);
  });

  it.each([["an open element", levels(33)], ["an element that closes itself", levels(32).replace("<g></g>", "<g>\n<path/></g>")]])("refuses the level 33 of elements: %s", (_, text) => {
    expect(isSvg(text)).toBe(true);
    expect(problem(text)).toMatch(/^Line [12]: a logo may hold at most 32 levels of elements inside each other\.$/);
  });
});

describe("the strict pass", () => {
  it.each(ACCEPTED)("accepts %s and changes nothing but the white space around it", (_, text) => {
    expect(isSvg(text)).toBe(true);
    expect(content.sanitizeSvgToDataUri(`\uFEFF${text}\n`)).toBe(`data:image/svg+xml;base64,${Buffer.from(text).toString("base64")}`);
    expect(problem(text)).toBeNull();
  });

  it.each(ADDRESSES)("a second namespace may have the known address %s", (address) => {
    const text = svg(PATH, ` xmlns:made="${address}"`);
    expect(isSvg(text)).toBe(true);
    expect(problem(text)).toBeNull();
  });

  it.each(VALUES)("a value of known signs and functions is accepted: %s", (attribute) => {
    const text = svg(`<g ${attribute}/>`);
    expect(isSvg(text)).toBe(true);
    expect(problem(text)).toBeNull();
  });

  it.each(OTHER_VALUES)("any other value is refused, in a valid file: %s", (attribute) => {
    const text = svg(`<g\n ${attribute}/>`);
    expect(isSvg(text)).toBe(true);
    expect(problem(text)).toBe(`Line 2: the attribute "${attribute.split("=")[0]}" holds a value that a logo may not hold.`);
  });

  it("only these refused cases are valid SVG: they are the limits of a logo, the others are broken files", () => {
    const allowed = REFUSED.filter(([, text]) => isSvg(text)).map(([what]) => what);
    expect(allowed).toEqual([
      "an element name outside ASCII", "an attribute name outside ASCII", "an element in other letters", "an attribute in other letters",
      "another xmlns further in", ...OTHER_ADDRESSES.map((address) => `a prefix with the address "${address}"`), "elements with the prefix svg", "another encoding", "an instruction inside", "a document type", "a part that is not read as markup", "a numbered character", "a numbered & sign",
      "a reference in written quotes", "a fault further down in a tag",
    ]);
  });

  it.each(REFUSED)("refuses %s and says what is wrong, and where", (_, text, sentence) => {
    expect(shown(text)).toBe(false);
    expect(problem(text)).toContain(sentence);
  });

  it.each(HOSTILE)("refuses %s for that reason, in a valid file", (_, text, sentence) => {
    expect(isSvg(text)).toBe(true);
    expect(shown(text)).toBe(false);
    expect(problem(text)).toContain(sentence);
  });

  it.each([
    ["before the document", (sign) => `${sign}${svg()}`],
    ["behind the document", (sign) => `${svg()}${sign}`],
    ["behind the document and an empty line", (sign) => `${svg()}\n${sign}\n`],
    ["in a title", (sign) => svg(`<title>a${sign}b</title>`)],
    ["in a value", (sign) => svg(`<g id="a${sign}b"/>`)],
    ["in a comment", (sign) => svg(`<!-- ${sign} -->`)],
    ["between two attributes", (sign) => svg(`<path fill="red"${sign}d="M0 0"/>`)],
  ])("each character that XML does not allow, %s: refused with the one sentence", (_, text) => {
    const codes = [...Array(32).keys()].filter((code) => ![9, 10, 13].includes(code)).concat(0xd800, 0xdbff, 0xdc00, 0xdfff, 0xfffe, 0xffff);
    for (const code of codes) expect(problem(text(String.fromCharCode(code))), code.toString(16)).toBe(UNREADABLE);
  });

  it("the characters beside them are read", () => {
    for (const sign of ["\t", "\n", "\r", "\x7f", "\x85", "\ud7ff", "\ue000", "\ufffd", "\u{10000}", "\u{10ffff}"]) expect(problem(svg(`<title>a${sign}b</title>`)), JSON.stringify(sign)).toBeNull();
  });

  it("a file of the largest size is read, and one byte more is refused for its size", () => {
    const room = content.MAX_LOGO_BYTES - Buffer.byteLength(svg("<title></title>"));
    const ofSize = (n) => svg(`<title>${"x".repeat(n)}</title>`);
    expect(problem(ofSize(room))).toBeNull();
    expect(problem(ofSize(room + 1))).toBe(`The file is larger than ${content.MAX_LOGO_BYTES} bytes.`);
    expect(problem(Buffer.from(ofSize(room + 1)))).toBe(`The file is larger than ${content.MAX_LOGO_BYTES} bytes.`);
  });

  it.each([[null], [undefined], [7]])("refuses %s, which is no file", (value) => expect(content.sanitizeSvgToDataUri(value)).toBeNull());

  it("the finding of the check carries the sentence and refuses the package", () => {
    const files = { "package.json": JSON.stringify({ name: "@example-org/made-up-connector", version: "0.1.0", cinatra: { kind: "connector", logo: "./logo.svg" } }), "logo.svg": svg("<title>Salt & Pepper</title>") };
    const { findings } = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) })));
    const [finding] = findings.filter((f) => f.rule === "manifest.logo-not-shown");
    expect(finding.file).toBe("logo.svg");
    expect(finding.severity).toBeUndefined();
    expect(finding.detail).toMatch(/\. The application shows one <svg> document/);
    expect(finding.detail).toContain('Line 1: an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;.');
  });

  it("the error of the generator carries the sentence", () => {
    const dir = mkdtempSync(join(tmpdir(), "logo-content-reader-"));
    try {
      writeFileSync(join(dir, "logo.svg"), svg("<title>Salt & Pepper</title>"));
      expect(resolveDeclaredLogoInPackage(dir, "./logo.svg")).toEqual({ dataUri: null, error: expect.stringMatching(/REJECTED by the SVG sanitizer — Line 1: an "&" starts none of .*&apos;\. The file must be /) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the bytes of a file, on every road that reads them", () => {
  const PKG = { name: "@example-org/made-up-connector", version: "0.1.0", cinatra: { kind: "connector", logo: "./logo.svg" } };
  const titled = (...middle) => Buffer.concat([Buffer.from(`<svg xmlns="${SVG}"><title>a`), Buffer.from(middle), Buffer.from("b</title></svg>")]);
  const findingOf = (findings) => findings.find((f) => f.rule === "manifest.logo-not-shown")?.detail ?? null;
  /** What each road says of a logo with these bytes; null is a logo that is shown. */
  const roads = (bytes) => {
    const dir = mkdtempSync(join(tmpdir(), "logo-content-reader-"));
    try {
      writeFileSync(join(dir, "logo.svg"), bytes);
      writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
      return {
        list: findingOf(checkExtensionFiles([{ path: "package.json", bytes: Buffer.from(JSON.stringify(PKG)) }, { path: "logo.svg", bytes: new Uint8Array(bytes) }]).findings),
        folder: findingOf(checkManifest(dir, PKG, builtInRules())),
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
    ["a zero inside", titled(0)],
    ["a zero beside the first sign", Buffer.from(`<\0${svg().slice(1)}`)],
    ["a form feed behind the document", Buffer.from(`${svg()}\f`)],
    ["UTF-16", Buffer.from(`\uFEFF${svg()}`, "utf16le")],
    ["UTF-16 without a mark", Buffer.from(svg(), "utf16le")],
    ["UTF-16 in the other order, without a mark", Buffer.from(svg(), "utf16le").swap16()],
  ])("%s cannot be read: refused with that one sentence", (_, bytes) => {
    const said = expect.stringContaining(UNREADABLE);
    expect(roads(bytes)).toEqual({ list: said, folder: said, host: said });
  });

  it.each([
    ["letters outside ASCII", titled(...Buffer.from("é星😀"))],
    ["the replacement sign that an author wrote", titled(...Buffer.from("\uFFFD"))],
    ["a byte order mark", Buffer.from(`\uFEFF${svg()}`)],
  ])("%s: shown", (_, bytes) => expect(roads(bytes)).toEqual({ list: null, folder: null, host: null }));

  it("a second byte order mark is a text outside of the document", () => {
    const said = expect.stringContaining("Line 1: text stands outside of <svg>.");
    expect(roads(Buffer.from(`\uFEFF\uFEFF${svg()}`))).toEqual({ list: said, folder: said, host: said });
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
  const PIECES = ["<", ">", "/", "=", '"', "'", "&", "&amp;", "&#65;", "&lt;", " ", "\n", "\u00a0", "\u0001", "\f", "\v", "\u2028", "\uFEFF", "\uFFFE", "\\", "é", "-", "--", "<!--", "-->", "]]>", "<?", "?>", "<![CDATA[", "<g>", "</g>", "<g/>", "</svg>", ' id="a"', " id='b'", ' xmlns=""', ' xmlns:a="b"', " xmlns:a=''", ' xmlns:xml="b"', ' xmlns:1="http://www.w3.org/1999/xlink"', ' xmlns:a:b="http://www.w3.org/1999/xlink"', ' xmlns:made="http://www.w3.org/1999/xlink"', "&AMP;", "url(#g)", "rgb(", ' a:id="x"', "xml", ":", "1"];
  const BASES = [
    ...ACCEPTED.map(([, text]) => text),
    svg(`<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><g><path d="M0 0" fill="url(#g)"/></g>`, ' xmlns:made="http://www.serif.com/"'),
  ];

  it("whatever the pass accepts, jsdom reads as an SVG document", () => {
    const { below, pick } = maker(8023);
    let accepted = 0;
    let broken = 0;
    for (let n = 0; n < 9000; n++) {
      let text = pick(BASES);
      for (let changes = 1 + below(3); changes > 0; changes--) {
        const at = below(text.length + 1);
        const cut = below(3) === 0 ? 0 : below(3) === 0 ? below(12) : 1;
        text = text.slice(0, at) + (below(4) === 0 ? "" : pick(PIECES)) + text.slice(at + cut);
      }
      if (!shown(text)) {
        broken += isSvg(document(text)) ? 0 : 1;
        continue;
      }
      accepted++;
      expect(isSvg(document(text)), JSON.stringify(text)).toBe(true);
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
    const words = ['"a b"', "'x > y'", '"&amp;"', "'it is \"so\"'", '"url(#g)"', '""'];
    const values = { id: words, class: words, fill: ['"none"', "'url(\"#g\")'", '"rgb(1 2 3)"', '""'], opacity: ['".5"', "' 1 '"] };
    const attributes = () => Object.keys(values).filter(() => below(3) === 0).map((name) => space() + name + pick(["=", " = ", "=\n"]) + pick(values[name])).join("");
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
