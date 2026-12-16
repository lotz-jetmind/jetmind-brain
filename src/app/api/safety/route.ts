import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

const day = 86_400_000;
const highRisks = new Set(["HIGH", "CRITICAL", "UNACCEPTABLE", "5", "4"]);
const closedTasks = ["Closed_Verified", "Closed"]; // Core: src/lib/safety/cap-status.ts

function rank(groups: Map<string, number>, limit?: number) {
    return [...groups].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, limit);
}

export async function GET() {
    const session = await getServerSession(authOptions);
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (session.user.role !== "SUPERADMIN") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
    const open = { status: { notIn: closedTasks } };
    try {
        // Count all records in a single snapshot. Only the six-month graph
        // needs individual timestamps. No narratives or personal data needed.
        const occurrences = prisma.mod1_occurrences.groupBy({
            by: ["status", "riskLevel", "flight_phase", "final_adrep_category", "ai_adrep_category"],
            _count: { _all: true },
        });
        const defects = prisma.defect.groupBy({ by: ["ataChapter"], _count: { _all: true } });
        const [groups, dates, riskAssessments, openCapTasks, overdueCap, openDefects, ata] = await prisma.$transaction([
            occurrences,
            prisma.mod1_occurrences.findMany({
                where: { event_datetime_utc: { gte: monthStart, lte: now } },
                select: { event_datetime_utc: true },
            }),
            prisma.mod2_risk_assessments.count(),
            prisma.mod2_cap_tasks.count({ where: open }),
            prisma.mod2_cap_tasks.count({ where: { ...open, due_date_utc: { lt: now } } }),
            prisma.defect.count({ where: { status: "OPEN" } }),
            defects,
        ], { isolationLevel: "RepeatableRead" });

        const byStatus = new Map<string, number>();
        const byRisk = new Map<string, number>();
        const byPhase = new Map<string, number>();
        const byCategory = new Map<string, number>();
        const byAta = new Map<string, number>();
        const add = (m: Map<string, number>, key: string, count: number) => m.set(key, (m.get(key) ?? 0) + count);
        let total = 0, highRisk = 0;
        for (const row of groups) {
            const count = row._count._all;
            total += count;
            if (row.riskLevel && highRisks.has(row.riskLevel.toUpperCase())) highRisk += count;
            add(byStatus, row.status, count);
            add(byRisk, row.riskLevel || "Unknown", count);
            add(byPhase, row.flight_phase || "Unknown", count);
            add(byCategory, row.final_adrep_category || row.ai_adrep_category || "Uncategorised", count);
        }
        for (const row of ata) add(byAta, row.ataChapter || "Unknown", row._count._all);

        const timeline = new Map<string, number>();
        for (let i = 0; i < 6; i++) {
            const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + i, 1));
            timeline.set(start.toISOString().slice(0, 7), 0);
        }
        let last7 = 0, prev7 = 0, last30 = 0;
        for (const { event_datetime_utc: date } of dates) {
            if (!date) continue;
            const age = now.getTime() - date.getTime();
            if (age <= 7 * day) last7++;
            else if (age <= 14 * day) prev7++;
            if (age <= 30 * day) last30++;
            add(timeline, date.toISOString().slice(0, 7), 1);
        }

        return NextResponse.json({
            summary: {
                total, last30, last7, highRisk,
                trendPct: prev7 ? Math.round((last7 - prev7) / prev7 * 100) : null,
                pendingTriage: byStatus.get("Pending_Triage") ?? 0,
                activeHazards: byStatus.get("Active_Hazard") ?? 0,
                openCapTasks, overdueCap, openDefects, riskAssessments,
            },
            charts: {
                byStatus: rank(byStatus, 8), byRisk: rank(byRisk),
                byPhase: rank(byPhase, 8), byCategory: rank(byCategory, 8),
                timeline: [...timeline], topAta: rank(byAta, 8),
            },
        });
    } catch {
        console.error("[brain/safety] summary unavailable");
        return NextResponse.json({ error: "DATA_UNAVAILABLE" }, { status: 503 });
    }
}
