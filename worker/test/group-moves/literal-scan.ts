// G-D21 guard for worker/src/group-moves/: every number is a deployment var
// read in group-moves/config.ts. This scanner reports numeric literals in
// code (comments, strings and template text are skipped; `${…}` expressions
// are scanned). 0 and 1 are always allowed; any other literal only in the config module,
// and there only as the value of `export const NAME = <literal>;`.

export interface LiteralHit {
  line: number;
  literal: string;
}

const NUMBER = /^(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)n?/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const NAMED_CONSTANT = /^\s*export\s+const\s+[A-Z][A-Z0-9_]*\s*(?::\s*number\s*)?=\s*[-\d.][\d_.eE+-]*\s*;\s*(?:\/\/.*)?$/;

/** Blank out comments and string/template text, keeping line structure and
 *  `${…}` expressions. Regex literals are not handled (none expected). */
function codeOnly(src: string): string {
  let out = "";
  let i = 0;
  // Stack of brace depths at which an open template's `${` returns to text.
  const templateStack: number[] = [];
  let depth = 0;
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  const scanTemplateText = () => {
    // At the char after a backtick or after the `}` closing a `${`.
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\") { out += blank(src.slice(i, i + 2)); i += 2; continue; }
      if (c === "`") { out += " "; i += 1; return; }
      if (c === "$" && src[i + 1] === "{") { out += "  "; i += 2; templateStack.push(depth); depth += 1; return; }
      out += blank(c); i += 1;
    }
  };
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += blank(src.slice(i, stop)); i = stop; continue;
    }
    if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += blank(src.slice(i, stop)); i = stop; continue;
    }
    if (c === "\"" || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      out += blank(src.slice(i, j + 1)); i = j + 1; continue;
    }
    if (c === "`") { out += " "; i += 1; scanTemplateText(); continue; }
    if (c === "{") { depth += 1; out += c; i += 1; continue; }
    if (c === "}") {
      depth -= 1;
      if (templateStack.length > 0 && templateStack[templateStack.length - 1] === depth) {
        templateStack.pop(); out += " "; i += 1; scanTemplateText(); continue;
      }
      out += c; i += 1; continue;
    }
    out += c; i += 1;
  }
  return out;
}

export function findStrayNumericLiterals(src: string, opts: { configModule: boolean }): LiteralHit[] {
  const hits: LiteralHit[] = [];
  const codeLines = codeOnly(src).split("\n");
  const rawLines = src.split("\n");
  codeLines.forEach((code, idx) => {
    if (opts.configModule && NAMED_CONSTANT.test(rawLines[idx] ?? "")) return;
    let k = 0;
    while (k < code.length) {
      const prev = k > 0 ? code[k - 1]! : " ";
      const rest = code.slice(k);
      const m = IDENT_CHAR.test(prev) || prev === "." ? null : rest.match(NUMBER);
      if (m && (/\d/.test(rest[0]!) || rest[0] === ".")) {
        const lit = m[0];
        const allowed = lit === "0" || lit === "1";
        if (!allowed) hits.push({ line: idx + 1, literal: lit });
        k += lit.length;
        continue;
      }
      k += 1;
    }
  });
  return hits;
}
