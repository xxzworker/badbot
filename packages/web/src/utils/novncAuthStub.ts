/** Stands in for noVNC's RSA-AES handshake (vite.config.ts): pibot's x11vnc asks for no password. */
export default class RSAAESAuthenticationState {
  constructor() {
    throw new Error("noVNC password authentication is not bundled");
  }
}
