/** Stands in for noVNC's deflator (vite.config.ts): clipboard upload is not wired up. */
export default class Deflator {
  deflate(): never {
    throw new Error("noVNC clipboard upload is not bundled");
  }
}
