// Bun's `with { type: "text" }` imports return the file's contents.
declare module "*.sh" {
  const content: string;
  export default content;
}
declare module "*.py" {
  const content: string;
  export default content;
}
// `with { type: "file" }` returns a path to the file, embedded in the compiled binary.
declare module "*.png" {
  const path: string;
  export default path;
}
