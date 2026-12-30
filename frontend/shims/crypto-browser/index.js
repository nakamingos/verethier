// Beacon only reaches for Node's crypto as a fallback; the browser's Web Crypto covers it.
module.exports = globalThis.crypto || {};
