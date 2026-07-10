// Ambient declaration for Vite-style `?raw` shader imports (e.g. cli/main.ts).
// The plain `*.wgsl` form is declared in packages/core/src/shaders/wgsl.d.ts,
// which is also part of the root typecheck program — declaring it again here
// would be a duplicate identifier, so this only covers the `?raw` variant.
declare module '*.wgsl?raw' {
  const content: string;
  export default content;
}
