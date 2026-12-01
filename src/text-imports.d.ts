// Bun's `with { type: "text" }` imports return the file's contents.
declare module "*.sh" {
  const content: string;
  export default content;
}
declare module "*.py" {
  const content: string;
  export default content;
}
