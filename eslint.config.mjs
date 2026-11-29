import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // The served app reaches the database only through the scoped handles of
    // src/db/app.ts: see docs/authorization.md.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/db/**", "src/**/*.test.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@/db/client",
              importNames: ["createDb"],
              message: "Use a scoped handle from @/db/app: it acts as someone.",
            },
            {
              name: "@/lib/env",
              importNames: ["databaseUrl", "DEFAULT_DATABASE_URL", "appDatabaseUrl"],
              message: "The app's connection is made in src/db/app.ts and nowhere else.",
            },
            {
              name: "postgres",
              allowTypeImports: true,
              message: "Use a scoped handle from @/db/app: it acts as someone.",
            },
            {
              name: "drizzle-orm/postgres-js",
              allowTypeImports: true,
              message: "Use a scoped handle from @/db/app: it acts as someone.",
            },
            {
              name: "@/db/migrate",
              message: "Migrations are run by scripts, as the migrating role.",
            },
          ],
          patterns: [
            {
              group: ["**/scripts/*", "@/db/seed/*", "@/db/testing/*"],
              message: "Scripts and seeds run as the migrating role, outside the app.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='DATABASE_URL']",
          message: "The migrating role's login is not the app's to read.",
        },
      ],
    },
  },
  {
    files: ["src/lib/env.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
  globalIgnores([
    ".next/**",
    "dist/**",
    "next-env.d.ts",
    "playwright-report/**",
    "test-results/**",
  ]),
]);
