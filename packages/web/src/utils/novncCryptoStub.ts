/** Stands in for noVNC's handshake crypto (vite.config.ts): pibot's x11vnc asks for no password. */
const unsupported = (): never => {
  throw new Error("noVNC password authentication is not bundled");
};

export default {
  generateKey: unsupported,
  exportKey: unsupported,
  importKey: unsupported,
  deriveBits: unsupported,
  digest: unsupported,
  encrypt: unsupported,
};
