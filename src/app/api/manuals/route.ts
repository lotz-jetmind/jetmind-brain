import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET() {
    const session = await getServerSession(authOptions);
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { role, orgId } = session.user;
    if (role !== "SUPERADMIN" || (orgId !== null && (typeof orgId !== "string" || !orgId.trim()))) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    try {
        const manualScope = orgId ? { orgId } : {};
        const amendmentScope = orgId ? { manual: { orgId } } : {};

        // Counts/charts and bounded display lists must describe the same
        // database snapshot. EASA proposals are platform records (the Core
        // model has no organisation field); the other queries are scoped.
        const [manuals, amendments, proposals, revisionList, manualGroups, amendmentGroups, proposalGroups] =
            await prisma.$transaction([
                prisma.doc_manuals.findMany({
                    where: manualScope,
                    select: {
                        id: true, manual_code: true, title: true,
                        current_revision: true, status: true, compliance_status: true,
                        current_effective_date_utc: true,
                        _count: { select: { chapters: true, amendments: true } },
                    },
                    orderBy: [{ manual_code: "asc" }, { id: "asc" }],
                    take: 20,
                }),
                prisma.mod9_10_amendments.findMany({
                    where: amendmentScope,
                    select: {
                        id: true, proposed_revision: true, status: true,
                        change_classification: true, requires_prior_approval: true,
                        ai_summary_of_changes: true, created_at: true, approved_at: true,
                    },
                    orderBy: [{ created_at: "desc" }, { id: "asc" }],
                    take: 10,
                }),
                prisma.sqms_AmendmentProposal.findMany({
                    select: {
                        id: true, regulationRef: true, authority: true, status: true,
                        sourceUrl: true, articleChanges: true, proposedAt: true,
                    },
                    orderBy: [{ proposedAt: "desc" }, { id: "asc" }],
                    take: 10,
                }),
                prisma.doc_manuals.findMany({
                    where: { ...manualScope, compliance_status: { not: "UP_TO_DATE" } },
                    select: { id: true, orgId: true, manual_code: true, title: true, compliance_status: true, current_revision: true },
                    orderBy: [{ manual_code: "asc" }, { id: "asc" }],
                    take: 10,
                }),
                prisma.doc_manuals.groupBy({
                    where: manualScope,
                    by: ["status", "compliance_status"],
                    _count: { _all: true },
                }),
                prisma.mod9_10_amendments.groupBy({
                    where: amendmentScope,
                    by: ["status"],
                    _count: { _all: true },
                }),
                prisma.sqms_AmendmentProposal.groupBy({
                    by: ["status"],
                    _count: { _all: true },
                }),
            ], { isolationLevel: "RepeatableRead" });

        const manualByStatus = new Map<string, number>();
        const manualByCompliance = new Map<string, number>();
        const amendmentByStatus = new Map<string, number>();
        const proposalByStatus = new Map<string, number>();
        const add = (map: Map<string, number>, key: string, count: number) => map.set(key, (map.get(key) ?? 0) + count);
        const total = (map: Map<string, number>) => [...map.values()].reduce((sum, count) => sum + count, 0);
        const ranked = (map: Map<string, number>) => [...map].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));

        for (const row of manualGroups) {
            add(manualByStatus, row.status, row._count._all);
            add(manualByCompliance, row.compliance_status, row._count._all);
        }
        for (const row of amendmentGroups) add(amendmentByStatus, row.status, row._count._all);
        for (const row of proposalGroups) add(proposalByStatus, row.status, row._count._all);

        const totalManuals = total(manualByStatus);
        const outdatedManuals = totalManuals - (manualByCompliance.get("UP_TO_DATE") ?? 0);
        const pendingAmendments = (amendmentByStatus.get("Draft_Editing") ?? 0)
            + (amendmentByStatus.get("Quarantine_Awaiting_LBA") ?? 0);
        const approvedAmendments = amendmentByStatus.get("Approved_Live") ?? 0;
        const pendingProposals = proposalByStatus.get("PENDING") ?? 0;

        const needsRevision = revisionList.map(m => ({
            id: m.id,
            code: m.manual_code,
            title: m.title,
            status: m.compliance_status,
            revision: m.current_revision,
            orgId: m.orgId,
        }));

        return NextResponse.json({
            summary: {
                totalManuals,
                outdatedManuals,
                pendingAmendments,
                approvedAmendments,
                pendingProposals,
                totalAmendments: total(amendmentByStatus),
                totalProposals: total(proposalByStatus),
            },
            charts: {
                manualByStatus: ranked(manualByStatus),
                manualByCompliance: ranked(manualByCompliance),
                amendmentByStatus: ranked(amendmentByStatus),
            },
            manuals: manuals.map(m => ({
                id: m.id, code: m.manual_code, title: m.title,
                revision: m.current_revision, status: m.status,
                compliance: m.compliance_status,
                chapters: m._count.chapters, amendments: m._count.amendments,
                effectiveDate: m.current_effective_date_utc,
            })),
            recentAmendments: amendments,
            proposals,
            needsRevision,
        });
    } catch {
        return NextResponse.json({ error: "Manual data unavailable" }, { status: 503 });
    }
}
