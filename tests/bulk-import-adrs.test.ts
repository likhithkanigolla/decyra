import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { bulkImportAdrsService } from "@/lib/api/decyra.functions";
import * as postgres from "@/integrations/database/postgres";

function makeAdrMarkdown(opts: {
  title: string;
  status?: string;
  tags?: string;
  context?: string;
  decision?: string;
  consequences?: string;
}) {
  return [
    `# ${opts.title}`,
    opts.status ? `\n**Status:** ${opts.status}` : "",
    opts.tags ? `**Tags:** ${opts.tags}` : "",
    opts.context !== undefined ? `\n## Context\n\n${opts.context}` : "",
    opts.decision !== undefined ? `\n## Decision\n\n${opts.decision}` : "",
    opts.consequences !== undefined ? `\n## Consequences\n\n${opts.consequences}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

describe("bulkImportAdrsService", () => {
  const userId = "11111111-1111-1111-1111-111111111111";
  const projectId = "22222222-2222-2222-2222-222222222222";

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws when project does not exist", async () => {
    vi.spyOn(postgres, "queryOne").mockResolvedValueOnce(null);

    await expect(
      bulkImportAdrsService(userId, {
        project_id: projectId,
        files: [
          {
            fileName: "adr-1.md",
            markdown: makeAdrMarkdown({
              title: "Use PostgreSQL",
              context: "Need DB",
              decision: "Use Postgres",
              consequences: "ACID",
            }),
          },
        ],
      }),
    ).rejects.toThrow("Project not found.");
  });

  it("throws permission error when user is neither admin nor project_admin", async () => {
    vi.spyOn(postgres, "queryOne").mockImplementation(async (sql) => {
      if (sql.includes("FROM projects WHERE id = $1")) {
        return { id: projectId, code: "DEC" };
      }
      return null;
    });

    await expect(
      bulkImportAdrsService(userId, {
        project_id: projectId,
        files: [
          {
            fileName: "adr-1.md",
            markdown: makeAdrMarkdown({
              title: "Use PostgreSQL",
              context: "Need DB",
              decision: "Use Postgres",
              consequences: "ACID",
            }),
          },
        ],
      }),
    ).rejects.toThrow("Only admins or project admins can import ADRs.");
  });

  it("rejects batches exceeding the 10 MB total size limit", async () => {
    await expect(
      bulkImportAdrsService(userId, {
        project_id: projectId,
        files: Array.from({ length: 25 }, (_, i) => ({
          fileName: `adr-${i}.md`,
          markdown: "a".repeat(450_000),
        })),
      }),
    ).rejects.toThrow("The selected ADR files exceed the 10 MB bulk import limit.");
  });

  it("imports explicit-ID and auto-assigned Markdown files as drafts", async () => {
    const insertedCalls: Array<{ sql: string; params: unknown[] }> = [];
    let autoSeq = 1;

    vi.spyOn(postgres, "queryOne").mockImplementation(async (sql, params = []) => {
      if (sql.includes("FROM projects WHERE id = $1")) {
        return { id: projectId, code: "DEC" };
      }
      if (sql.includes("FROM user_roles")) return null;
      if (sql.includes("FROM project_members")) return { 1: 1 }; // project_admin
      if (sql.includes("FROM adrs WHERE project_id = $1 AND lower(full_id)")) return null;
      if (sql.includes("FROM adrs WHERE project_id = $1 AND lower(title)")) return null;
      if (sql.includes("INSERT INTO adrs")) {
        insertedCalls.push({ sql, params });
        // Explicit ID has 13 params; auto-assigned has 11 params
        const isExplicit = params.length === 13;
        const fullId = isExplicit
          ? String(params[12])
          : `DEC-ADR-${String(autoSeq++).padStart(3, "0")}`;
        return { id: `adr-${fullId}`, full_id: fullId };
      }
      return null;
    });

    const result = await bulkImportAdrsService(userId, {
      project_id: projectId,
      files: [
        {
          fileName: "DEC-ADR-010-use-postgres.md",
          markdown: makeAdrMarkdown({
            title: "[DEC-ADR-010]: Use PostgreSQL",
            status: "published", // Must still be imported as draft
            tags: "database, storage",
            context: "Need relational storage",
            decision: "Adopt PostgreSQL 18",
            consequences: "Strong consistency",
          }),
        },
        {
          fileName: "docs/adr/use-redis.markdown",
          markdown: makeAdrMarkdown({
            title: "Use Redis for Caching",
            status: "approved", // Must still be imported as draft
            context: "High read load",
            decision: "Introduce Redis",
            consequences: "Extra infra to manage",
          }),
        },
      ],
    });

    expect(result.imported).toBe(2);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.files).toEqual([
      "DEC-ADR-010-use-postgres.md → DEC-ADR-010",
      "docs/adr/use-redis.markdown → DEC-ADR-001",
    ]);

    expect(insertedCalls).toHaveLength(2);
    // First insert has explicit adr_number=10, full_id='DEC-ADR-010', and status='draft'
    expect(insertedCalls[0].sql).toContain("'draft'");
    expect(insertedCalls[0].params[11]).toBe(10);
    expect(insertedCalls[0].params[12]).toBe("DEC-ADR-010");
    // Second insert omits adr_number and full_id so DB trigger assigns them, and uses status='draft'
    expect(insertedCalls[1].sql).toContain("'draft'");
    expect(insertedCalls[1].params).toHaveLength(11);
    expect(insertedCalls[1].params[1]).toBe("Use Redis for Caching");
  });

  it("skips non-markdown, mismatched project code, missing sections, and batch duplicates", async () => {
    vi.spyOn(postgres, "queryOne").mockImplementation(async (sql) => {
      if (sql.includes("FROM projects WHERE id = $1")) return { id: projectId, code: "DEC" };
      if (sql.includes("FROM user_roles")) return { 1: 1 };
      if (sql.includes("FROM adrs WHERE project_id = $1")) return null;
      if (sql.includes("INSERT INTO adrs")) return { id: "adr-1", full_id: "DEC-ADR-005" };
      return null;
    });

    const validMd = makeAdrMarkdown({
      title: "[DEC-ADR-005]: Valid ADR",
      context: "Some context",
      decision: "Some decision",
      consequences: "Some consequences",
    });

    const result = await bulkImportAdrsService(userId, {
      project_id: projectId,
      files: [
        { fileName: "readme.txt", markdown: validMd },
        {
          fileName: "OTHER-ADR-001.md",
          markdown: makeAdrMarkdown({
            title: "[OTHER-ADR-001]: Wrong Project",
            context: "C",
            decision: "D",
            consequences: "E",
          }),
        },
        {
          fileName: "incomplete.md",
          markdown: "# Incomplete ADR\n\n## Context\n\nOnly context",
        },
        {
          fileName: "ab.md",
          markdown: makeAdrMarkdown({
            title: "ab",
            context: "C",
            decision: "D",
            consequences: "E",
          }),
        },
        { fileName: "DEC-ADR-005-first.md", markdown: validMd },
        { fileName: "DEC-ADR-005-dup.md", markdown: validMd },
      ],
    });

    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(5);
    expect(result.skippedDetails).toEqual([
      { file: "readme.txt", reason: "Non-markdown file or unsupported format" },
      {
        file: "OTHER-ADR-001.md",
        reason: "Project code 'OTHER' does not match current project 'DEC'",
      },
      {
        file: "incomplete.md",
        reason: "Missing required ADR sections (Context, Decision, Consequences)",
      },
      { file: "ab.md", reason: "ADR title must be at least 3 characters" },
      {
        file: "DEC-ADR-005-dup.md",
        reason: "Duplicate ADR identifier (DEC-ADR-005) already processed in this import",
      },
    ]);
  });

  it("skips existing ADRs when update_existing is false and updates them when true", async () => {
    const updatedIds: string[] = [];

    vi.spyOn(postgres, "queryOne").mockImplementation(async (sql, params = []) => {
      if (sql.includes("FROM projects WHERE id = $1")) return { id: projectId, code: "DEC" };
      if (sql.includes("FROM user_roles")) return { 1: 1 };
      if (sql.includes("FROM adrs WHERE project_id = $1 AND lower(full_id)")) {
        return { id: "existing-explicit", full_id: "DEC-ADR-002" };
      }
      if (sql.includes("FROM adrs WHERE project_id = $1 AND lower(title)")) {
        return { id: "existing-title", full_id: "DEC-ADR-003" };
      }
      if (sql.includes("UPDATE adrs")) {
        updatedIds.push(String(params[9]));
        return { id: String(params[9]) };
      }
      return null;
    });

    const files = [
      {
        fileName: "DEC-ADR-002.md",
        markdown: makeAdrMarkdown({
          title: "[DEC-ADR-002]: Existing Explicit",
          context: "Updated C",
          decision: "Updated D",
          consequences: "Updated E",
        }),
      },
      {
        fileName: "existing-by-title.md",
        markdown: makeAdrMarkdown({
          title: "Existing Title ADR",
          context: "Updated C2",
          decision: "Updated D2",
          consequences: "Updated E2",
        }),
      },
    ];

    const skipResult = await bulkImportAdrsService(userId, {
      project_id: projectId,
      files,
      update_existing: false,
    });
    expect(skipResult.imported).toBe(0);
    expect(skipResult.updated).toBe(0);
    expect(skipResult.skipped).toBe(2);
    expect(updatedIds).toHaveLength(0);

    const updateResult = await bulkImportAdrsService(userId, {
      project_id: projectId,
      files,
      update_existing: true,
    });
    expect(updateResult.imported).toBe(0);
    expect(updateResult.updated).toBe(2);
    expect(updateResult.skipped).toBe(0);
    expect(updateResult.updatedFiles).toEqual([
      "DEC-ADR-002.md → DEC-ADR-002",
      "existing-by-title.md → DEC-ADR-003",
    ]);
    expect(updatedIds).toEqual(["existing-explicit", "existing-title"]);
  });
});
