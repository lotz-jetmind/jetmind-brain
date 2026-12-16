import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET() {
    const session = await getServerSession(authOptions);
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (session.user.role !== "SUPERADMIN") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    try {
        const [
            users, orgs, flights,
            occurrences, highRisk, pendingTriage,
            openL1, openL2, overdueFindings,
            totalAudits, openAmendments,
            totalManuals, outdatedManuals,
            memories,
        ] = await Promise.all([
            prisma.user.count(),
            prisma.organization.count(),
            prisma.flight.count(),
            prisma.mod1_occurrences.count(),
            prisma.mod1_occurrences.count({ where: { riskLevel: { in: ["HIGH", "CRITICAL", "UNACCEPTABLE"] } } }),
            prisma.mod1_occurrences.count({ where: { status: "Pending_Triage" } }),
            prisma.sqms_Finding.count({ where: { state: { not: "CLOSED" }, severity: "LEVEL1" } }),
            prisma.sqms_Finding.count({ where: { state: { not: "CLOSED" }, severity: "LEVEL2" } }),
            prisma.sqms_Finding.count({ where: { state: { not: "CLOSED" }, dueClosure: { lt: new Date() } } }),
            prisma.sqms_Audit.count(),
            prisma.mod9_10_amendments.count({ where: { status: { in: ["Draft_Editing", "Quarantine_Awaiting_LBA"] } } }),
            prisma.doc_manuals.count(),
            prisma.doc_manuals.count({ where: { compliance_status: { not: "UP_TO_DATE" } } }),
            prisma.sys_brain_memory.count(),
        ]);

        // Overall platform health score
        const healthScore = Math.max(0, Math.min(100,
            100 - (openL1 * 15) - (openL2 * 5) - (overdueFindings * 3) - (highRisk * 8) - (pendingTriage * 2) - (outdatedManuals * 2)
        ));

        return NextResponse.json({
            platform: { users, orgs, flights, healthScore },
            safety: { occurrences, highRisk, pendingTriage },
            audit: { openL1, openL2, overdueFindings, totalAudits },
            manuals: { totalManuals, outdatedManuals, openAmendments },
            brain: { memories },
        });
    } catch {
        console.error("[brain/stats] data unavailable");
        return NextResponse.json({ error: "DATA_UNAVAILABLE" }, { status: 503 });
    }
}
