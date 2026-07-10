// `@metamask/jazzicon` ships no type declarations and there is no
// `@types/metamask__jazzicon` package. The module's single default export is
// `generateIdenticon(diameter, seed)`, which builds and returns a `<div>`
// container element (see the package's `index.js` / `paper.js`).
declare module '@metamask/jazzicon' {
  export default function jazzicon(diameter: number, seed: number): HTMLElement;
}
