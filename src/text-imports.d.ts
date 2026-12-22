// Import attributes (`import text from "./x.md" with { type: "text" }`) are bundled by Bun's build.
declare module "*.md" {
  const text: string;
  export default text;
}
declare module "*.toml" {
  const text: string;
  export default text;
}
