// Preloaded first by the phone bridge (scripts/build-phone-bridge.mjs fills in RANGES). nodejs-mobile has no ICU
// (property escapes, strict TextDecoder): this fills both gaps. Without ICU property data, so `\p{L}` fails to compile there. Expand \p{..} / \P{..} into explicit code point ranges before
// the engine sees the pattern. Regex literals are turned into `new RegExp(..)` at bundle time, so this sees them too.
import util from "node:util";
import { syncBuiltinESMExports } from "node:module";

/* global __RANGES__ -- replaced with the range table by build-phone-bridge.mjs */
const RANGES = __RANGES__;
const Native = RegExp;
const supported = (() => {
  try {
    new Native("\\p{L}", "u");
    return true;
  } catch {
    return false;
  }
})();

// PAWS_FORCE_REGEXP_SHIM=1 turns it on where the engine has ICU too, to test it on a desktop.
if (!supported || process.env.PAWS_FORCE_REGEXP_SHIM) {
  const cp = (n) => "\\u{" + n.toString(16) + "}";
  const body = (ranges) => ranges.map(([a, b]) => (a === b ? cp(a) : cp(a) + "-" + cp(b))).join("");
  const complement = (ranges) => {
    const out = [];
    let next = 0;
    for (const [a, b] of ranges) {
      if (a > next) out.push([next, a - 1]);
      next = b + 1;
    }
    if (next <= 0x10ffff) out.push([next, 0x10ffff]);
    return out;
  };
  const expand = (src) => {
    let out = "";
    let inClass = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "\\" && (src[i + 1] === "p" || src[i + 1] === "P") && src[i + 2] === "{") {
        const end = src.indexOf("}", i);
        const ranges = end < 0 ? undefined : RANGES[src.slice(i + 3, end)];
        if (!ranges) throw new SyntaxError("Invalid regular expression: /" + src + "/: Invalid property name");
        const chars = body(src[i + 1] === "p" ? ranges : complement(ranges));
        out += inClass ? chars : "[" + chars + "]";
        i = end;
      } else if (c === "\\") {
        out += c + (src[++i] ?? "");
      } else {
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        out += c;
      }
    }
    return out;
  };
  function PawsRegExp(pattern, flags) {
    const wide = typeof pattern === "string" && /[uv]/.test(flags ?? "") && /\\[pP]\{/.test(pattern);
    return Reflect.construct(Native, [wide ? expand(pattern) : pattern, flags], new.target ?? PawsRegExp);
  }
  Object.setPrototypeOf(PawsRegExp, Native);
  // Shared prototype: `x instanceof RegExp` stays true for regexes created natively.
  PawsRegExp.prototype = Native.prototype;
  globalThis.RegExp = PawsRegExp;
}

// nodejs-mobile has no ICU, so `new TextDecoder("utf-8", { fatal: true })` throws ERR_NO_ICU. The Tor WASM glue
// (tor-js, hash-pinned, so not editable) builds exactly that decoder. Keep `fatal` working: decode without it, then
// reject the input unless it re-encodes to the same bytes (valid UTF-8 round-trips; anything else did not).
const strictDecoder = (() => {
  try {
    new TextDecoder("utf-8", { fatal: true });
    return false;
  } catch (error) {
    return error?.code === "ERR_NO_ICU";
  }
})();
if (strictDecoder || process.env.PAWS_FORCE_REGEXP_SHIM) {
  const Base = TextDecoder;
  class PawsTextDecoder extends Base {
    #fatal;
    #ignoreBOM;
    constructor(label, options = {}) {
      super(label, { ...options, fatal: false });
      this.#fatal = Boolean(options?.fatal);
      this.#ignoreBOM = Boolean(options?.ignoreBOM);
    }
    get fatal() {
      return this.#fatal;
    }
    decode(input, options) {
      const text = super.decode(input, options);
      if (this.#fatal && input !== undefined && !options?.stream) {
        let bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
        if (!this.#ignoreBOM && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3);
        const again = new TextEncoder().encode(this.#ignoreBOM || text[0] !== "\ufeff" ? text : text.slice(1));
        if (again.length !== bytes.length || again.some((byte, i) => byte !== bytes[i])) {
          throw new TypeError("The encoded data was not valid for encoding utf-8");
        }
      }
      return text;
    }
  }
  globalThis.TextDecoder = PawsTextDecoder;
  util.TextDecoder = PawsTextDecoder;
  syncBuiltinESMExports();
}
