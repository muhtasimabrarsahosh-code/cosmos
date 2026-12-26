// test/register-alias.mjs
//
// Lets Node's built-in test runner load the project's TypeScript files directly.
// Node strips the types itself, but it doesn't know the "@/" alias from tsconfig.json,
// so this maps "@/lib/x" to "<project root>/lib/x.ts". Used only by "npm test".

import { registerHooks } from "node:module";

const PROJECT_ROOT = new URL("../", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith("@/")) return nextResolve(specifier, context);
    return nextResolve(new URL(`${specifier.slice(2)}.ts`, PROJECT_ROOT).href, context);
  },
});
