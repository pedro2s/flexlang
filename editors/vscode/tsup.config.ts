import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/client/extension.ts", "src/server/server.ts"],
  format: ["cjs"],
  target: "node18",
  outDir: "dist",
  external: ["vscode"],
  noExternal: [
    "vscode-languageclient",
    "vscode-languageserver",
    "vscode-languageserver-textdocument",
    "vscode-languageserver-protocol",
    "vscode-languageserver-types",
    "vscode-jsonrpc"
  ],
  clean: true,
  sourcemap: false,
});
