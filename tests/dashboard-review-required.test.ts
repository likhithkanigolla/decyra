import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { QueryResult } from "pg";
import { dashboardStatsService } from "@/lib/api/decyra.functions";
import * as postgres from "@/integrations/database/postgres";

describe("Dashboard Review Required Query", () => {
  const userId = "11111111-1111-1111-1111-111111111111";

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("verifies the reviewRequired SQL query excludes rejected reviews, approved reviews, and author's own ADRs", async () => {
    let capturedReviewSql = "";

    vi.spyOn(postgres, "queryOne").mockImplementation(async (sql) => {
      if (sql.includes("FROM user_roles WHERE user_id = $1 AND role = 'admin'")) {
        return null;
      }
      if (sql.includes("COUNT(*) AS count FROM comments")) {
        return { count: "0" };
      }
      if (sql.includes("COUNT(*) AS count FROM notifications")) {
        return { count: "0" };
      }
      return null;
    });

    vi.spyOn(postgres, "query").mockImplementation(async (sql) => {
      if (sql.includes("WHERE a.status = 'under_review'")) {
        capturedReviewSql = sql;
        return {
          rows: [
            {
              id: "adr-1",
              full_id: "DEC-001",
              title: "Needs Review",
              status: "under_review",
              updated_at: new Date().toISOString(),
              assigned_to: null,
              current_version: 0,
              proj_name: "Decyra",
              proj_code: "DEC",
              is_assigned_to_me: false,
            },
          ],
        } as unknown as QueryResult<Record<string, unknown>>;
      }
      return { rows: [] } as unknown as QueryResult<Record<string, unknown>>;
    });

    const result = await dashboardStatsService(userId);

    expect(capturedReviewSql).toContain("WHERE a.status = 'under_review'");
    // Must exclude the user's own ADR while still allowing ADRs with no author.
    expect(capturedReviewSql).toContain("a.author_id IS DISTINCT FROM $1");
    // Must exclude ANY existing approval/rejection by this user (not just approve)
    expect(capturedReviewSql).toContain(
      "NOT EXISTS (\n               SELECT 1 FROM approvals ap\n               WHERE ap.adr_id = a.id AND ap.user_id = $1\n             )",
    );
    // Must NOT have AND ap.decision = 'approve'
    expect(capturedReviewSql).not.toContain("ap.decision = 'approve'");

    expect(result.reviewRequired).toHaveLength(1);
    expect(result.reviewRequired[0].id).toBe("adr-1");
  });

  it("counts visible ADRs across all accessible projects independently of the recent limit", async () => {
    let capturedCountsSql = "";
    let capturedCountsParams: unknown[] = [];
    let capturedReviewSql = "";

    vi.spyOn(postgres, "queryOne").mockImplementation(async (sql, params) => {
      if (sql.includes("FROM user_roles WHERE user_id = $1 AND role = 'admin'")) {
        return null;
      }
      if (sql.includes("COUNT(*) FILTER (WHERE a.status = 'under_review')")) {
        capturedCountsSql = sql;
        capturedCountsParams = params ?? [];
        return {
          total: "27",
          draft: "2",
          under_review: "13",
          approved: "0",
          published: "10",
          superseded: "0",
          rejected: "2",
        };
      }
      if (sql.includes("COUNT(*) AS count FROM comments")) {
        return { count: "0" };
      }
      if (sql.includes("COUNT(*) AS count FROM notifications")) {
        return { count: "0" };
      }
      return null;
    });

    vi.spyOn(postgres, "query").mockImplementation(async (sql) => {
      if (sql.includes("WHERE a.status = 'under_review'")) {
        capturedReviewSql = sql;
        return {
          rows: [
            {
              id: "adr-unassigned",
              full_id: "CTOP-ADR-010",
              title: "Unassigned review",
              status: "under_review",
              updated_at: new Date().toISOString(),
              assigned_to: null,
              current_version: 0,
              proj_name: "CTOP",
              proj_code: "CTOP",
              is_assigned_to_me: false,
            },
          ],
        } as unknown as QueryResult<Record<string, unknown>>;
      }
      if (sql.includes("ORDER BY a.updated_at DESC LIMIT 20")) {
        return {
          rows: Array.from({ length: 20 }, (_, index) => ({
            id: `recent-${index}`,
            status: index < 3 ? "under_review" : "published",
            project_id: `project-${index % 3}`,
          })),
        } as unknown as QueryResult<Record<string, unknown>>;
      }
      if (sql.includes("SELECT p.id, p.name, p.code FROM projects p")) {
        return {
          rows: [
            { id: "project-1", code: "DTSC" },
            { id: "project-2", code: "CTOP" },
            { id: "project-3", code: "SCRCGM" },
          ],
        } as unknown as QueryResult<Record<string, unknown>>;
      }
      return { rows: [] } as unknown as QueryResult<Record<string, unknown>>;
    });

    const result = await dashboardStatsService(userId);

    expect(result.recent).toHaveLength(20);
    expect(result.projectsCount).toBe(3);
    expect(result.counts).toEqual({
      total: 27,
      draft: 2,
      under_review: 13,
      approved: 0,
      published: 10,
      superseded: 0,
      rejected: 2,
    });
    expect(
      Object.values(result.counts)
        .slice(1)
        .reduce((sum, count) => sum + count, 0),
    ).toBe(result.counts.total);
    expect(capturedCountsSql).toContain("JOIN projects p ON p.id = a.project_id");
    expect(capturedCountsSql).toContain("EXISTS (");
    expect(capturedCountsSql).toContain("pm.project_id = a.project_id AND pm.user_id = $1");
    expect(capturedCountsSql).not.toContain("LIMIT 20");
    expect(capturedCountsParams).toEqual([userId]);

    expect(result.reviewRequired).toHaveLength(1);
    expect(result.reviewRequired[0].current_version).toBe(0);
    expect(result.reviewRequired[0].assigned_to).toBeNull();
    expect(capturedReviewSql).toContain("a.author_id IS DISTINCT FROM $1");
    const reviewFilters = capturedReviewSql.split("WHERE")[1].split("ORDER BY")[0];
    expect(reviewFilters).not.toMatch(/current_version\s*[><=]/);
    expect(reviewFilters).not.toContain("assigned_to");
  });
});
