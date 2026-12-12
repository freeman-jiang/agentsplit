// Effect initializes its UTF-8 codecs when the debug ledger loads. JavaScriptCore
// has no DOM. These two operations handle the complete strings used by Effect.
Object.assign(globalThis, {
  TextEncoder: function () {
    return { encode: (s: string) => Uint8Array.from(unescape(encodeURIComponent(s)), (c) => c.charCodeAt(0)) }
  },
  TextDecoder: function () {
    return { decode: (bytes: Uint8Array) => decodeURIComponent(escape(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))) }
  },
})
