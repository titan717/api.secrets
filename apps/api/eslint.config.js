// Flat config. Strict rules for the rewritten modules; legacy data modules warn on `any`
// until they are rewritten in later rounds.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "test-results/**", "playwright-report/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: "module" },
    rules: {
      "no-console": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
    },
  },
  {
    files: [
      "src/modules/{attachments,conversations,docks,messages,moments,notes,notifications,tasks,users,vault}/**",
      "src/db/seed.ts",
      "src/db/index.ts",
      "src/modules/realtime/bus.ts",
      "src/lib/views.ts",
    ],
    rules: { "@typescript-eslint/no-explicit-any": "warn" },
  },
  {
    files: ["test/**", "e2e/**"],
    rules: { "@typescript-eslint/no-explicit-any": "off", "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
