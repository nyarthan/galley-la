import * as Cloudflare from "alchemy/Cloudflare";

export const Database = Cloudflare.D1.Database("Database", {
  migrationsDir: "./migrations",
});

export const Storage = Cloudflare.R2.Bucket("Storage");
