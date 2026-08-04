import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2018",
  external: ["obsidian"],
  sourcemap: false,
  minify: true,
  logLevel: "info",
});
