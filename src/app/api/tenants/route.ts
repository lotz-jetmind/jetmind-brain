import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET() {
    const session = await getServerSession(authOptions);
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (session.user.role !== "SUPERADMIN") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    try {
        const orgs = await prisma.organization.findMany({
            select: {
                id: true,
                name: true,
                slug: true,
                createdAt: true,
                _count: { select: { users: true } },
            },
            orderBy: { createdAt: "desc" },
            take: 100,
        });
        return NextResponse.json(orgs);
    } catch {
        console.error("[brain/tenants] data unavailable");
        return NextResponse.json({ error: "DATA_UNAVAILABLE" }, { status: 503 });
    }
}
