/** Stands in for noVNC's H.264 decoder (vite.config.ts): x11vnc never sends H.264 rectangles. */
export default class H264Decoder {
  decodeRect(): never {
    throw new Error("noVNC H.264 decoding is not bundled");
  }
}
