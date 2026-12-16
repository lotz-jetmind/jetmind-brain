import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { Prisma } from "@/generated/prisma";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

async function scope() {
    const session = await getServerSession(authOptions);
    if (!session?.user) return { refused: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
    const { role, orgId } = session.user;
    if (role !== "SUPERADMIN" || (orgId !== null && (typeof orgId !== "string" || !orgId.trim()))) {
        return { refused: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
    }
    // A null organisation denotes platform notes only. Never omit this filter.
    return { orgId };
}

const select = {
    id: true, topic: true, summary: true, confidence: true,
    source: true, created_at: true, expires_at: true,
} as const;

export async function GET() {
    const access = await scope();
    if (access.refused) return access.refused;
    try {
        const memories = await prisma.sys_brain_memory.findMany({
            where: { orgId: access.orgId, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
            select, orderBy: { updated_at: "desc" }, take: 20,
        });
        return NextResponse.json(memories);
    } catch {
        return NextResponse.json({ error: "Memory unavailable" }, { status: 503 });
    }
}

export async function POST(req: NextRequest) {
    const access = await scope();
    if (access.refused) return access.refused;
    const body = await req.json().catch(() => null);
    if (typeof body?.topic !== "string" || !body.topic.trim() ||
        typeof body.summary !== "string" || !body.summary.trim()) {
        return NextResponse.json({ error: "topic and summary are required" }, { status: 400 });
    }
    if (body.rawData != null && (typeof body.rawData !== "object" || Array.isArray(body.rawData))) {
        return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
    }
    const raw: Prisma.InputJsonObject | undefined = body.rawData ?? undefined;
    try {
        const memory = await prisma.sys_brain_memory.create({
            data: {
                orgId: access.orgId, topic: body.topic.trim(), summary: body.summary.trim(),
                ...(raw ? { raw_data: raw } : {}), source: "brain-user",
                expires_at: new Date(Date.now() + 7 * 86_400_000),
            },
            select,
        });
        return NextResponse.json(memory);
    } catch {
        return NextResponse.json({ error: "Failed to save memory" }, { status: 500 });
    }
}
