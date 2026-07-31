import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Path } from "effect";

const TestLayer = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
  SqliteClient.layer({
    disableWAL: true,
    filename: ":memory:",
  }),
);

const prepareDatabase = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqliteClient.SqliteClient;
  const migrationFiles = [
    "0001_initial.sql",
    "0002_github_control_plane.sql",
    "0003_repository_scheduling.sql",
    "0004_stagger_repository_schedules.sql",
  ];

  for (const migrationFile of migrationFiles) {
    const migration = yield* fileSystem.readFileString(path.resolve("migrations", migrationFile));
    const statements = migration
      .split(";")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);

    yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
      discard: true,
    });
  }

  return sql;
});

describe("D1 migrations", () => {
  it.effect("creates the control-plane tables", () =>
    Effect.gen(function* () {
      const sql = yield* prepareDatabase;
      const tables = yield* sql.unsafe<{ readonly name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
      );
      const foreignKeyViolations = yield* sql.unsafe("PRAGMA foreign_key_check");

      assert.deepStrictEqual(
        tables.map(({ name }) => name),
        [
          "attempts",
          "github_installations",
          "github_webhook_deliveries",
          "repositories",
          "runs",
          "workflow_instances",
        ],
      );
      assert.deepStrictEqual(foreignKeyViolations, []);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("deduplicates GitHub webhook deliveries", () =>
    Effect.gen(function* () {
      const sql = yield* prepareDatabase;

      yield* sql`
        INSERT INTO github_webhook_deliveries
          (delivery_id, event_name, payload_object_key, status)
        VALUES
          (${"delivery-1"}, ${"installation"}, ${"github-webhooks/delivery-1.json"}, ${"queued"})
      `;
      const duplicate = yield* Effect.exit(sql`
        INSERT INTO github_webhook_deliveries
          (delivery_id, event_name, payload_object_key, status)
        VALUES
          (${"delivery-1"}, ${"installation"}, ${"github-webhooks/delivery-1-copy.json"}, ${"queued"})
      `);

      assert.isTrue(Exit.isFailure(duplicate));
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("prevents overlapping runs across the single container slot", () =>
    Effect.gen(function* () {
      const sql = yield* prepareDatabase;

      yield* sql`
        INSERT INTO repositories
          (github_repository_id, github_installation_id, owner, name)
        VALUES
          (${1}, ${2}, ${"example"}, ${"one"}),
          (${3}, ${2}, ${"example"}, ${"two"})
      `;
      yield* sql`
        INSERT INTO runs
          (id, github_repository_id, trigger, dry_run, status)
        VALUES
          (${"run-1"}, ${1}, ${"scheduled"}, ${0}, ${"running"})
      `;
      const overlap = yield* Effect.exit(sql`
        INSERT INTO runs
          (id, github_repository_id, trigger, dry_run, status)
        VALUES
          (${"run-2"}, ${3}, ${"scheduled"}, ${0}, ${"pending"})
      `);

      assert.isTrue(Exit.isFailure(overlap));
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("prevents overlapping runs for a repository", () =>
    Effect.gen(function* () {
      const sql = yield* prepareDatabase;

      yield* sql`
        INSERT INTO repositories
          (github_repository_id, github_installation_id, owner, name)
        VALUES
          (${1}, ${2}, ${"example"}, ${"repository"})
      `;
      yield* sql`
        INSERT INTO runs
          (id, github_repository_id, trigger, dry_run, status)
        VALUES
          (${"run-1"}, ${1}, ${"manual"}, ${1}, ${"pending"})
      `;

      const duplicate = yield* Effect.exit(sql`
        INSERT INTO runs
          (id, github_repository_id, trigger, dry_run, status)
        VALUES
          (${"run-2"}, ${1}, ${"manual"}, ${1}, ${"pending"})
      `);

      assert.isTrue(Exit.isFailure(duplicate));
    }).pipe(Effect.provide(TestLayer)),
  );
});
