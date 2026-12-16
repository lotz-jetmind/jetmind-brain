import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { GoogleGenerativeAI } from "@google/generative-ai";

const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY!);

export async function POST(req: NextRequest) {
    const session = await getServerSession(authOptions);
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { role, orgId } = session.user;
    if (role !== "SUPERADMIN" || (orgId !== null && (typeof orgId !== "string" || !orgId.trim()))) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { manualId, regulationChange } = (await req.json().catch(() => null)) ?? {};
    if (typeof manualId !== "string" || !manualId.trim() || typeof regulationChange !== "string" || !regulationChange.trim()) {
        return NextResponse.json({ error: "Manual and proposed change required" }, { status: 400 });
    }

    try {
        // Only use chapter headings for this preliminary proposal.
        const manual = await prisma.doc_manuals.findUnique({
            where: { id: manualId, ...(orgId ? { orgId } : {}) },
            select: {
                id: true, manual_code: true, title: true,
                current_revision: true, regulatory_framework: true,
                chapters: {
                    select: {
                        chapter_number: true, title: true,
                    },
                    orderBy: [{ sort_order: "asc" }, { id: "asc" }],
                    take: 10,
                },
            },
        });

        if (!manual) return NextResponse.json({ error: "Manual not found" }, { status: 404 });

        const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || "gemini-2.0-flash" });

        const prompt = `Du bist ein EASA Compliance-Experte und Aviation Manual Editor.

AUFGABE: Analysiere folgende EASA Regulierungsänderung und erstelle einen präzisen Diff-Vorschlag für das betroffene Manual.

REGULIERUNGSÄNDERUNG:
${regulationChange}

MANUAL: ${manual.manual_code} — ${manual.title}
Aktuelle Revision: ${manual.current_revision}
Framework: ${manual.regulatory_framework || "EASA Air Ops"}

MANUALSTRUKTUR (Auszug):
${manual.chapters.map(c => `Kapitel ${c.chapter_number}: ${c.title}`).join("\n")}

Die Liste enthält höchstens zehn Kapitelüberschriften. Der bestehende Wortlaut liegt nicht vor.
Erfinde keinen Alttext, keine Fristen und keine Freigaben. Kennzeichne den Vorschlag als ungeprüften Entwurf.

ERSTELLE:
1. **Betroffene Kapitel** — welche Abschnitte müssen geändert werden?
2. **Änderungsklassifikation** — Minor (Mod 9) oder Major (Mod 10 / Prior Approval)?
3. **Konkrete Textänderungen** — schlage neue Formulierungen vor und markiere den erforderlichen Abgleich mit dem Original
4. **Begründung** — warum ist diese Änderung regulatorisch erforderlich?
5. **Frist** — nur bei ausdrücklicher Angabe in der vorliegenden Änderung, sonst als offen ausweisen.
6. **Nächste Schritte** — was muss der Compliance Manager tun?

Sei präzise wie ein erfahrener CAMO/Quality Manager. Nutze Markdown-Formatierung.`;

        const result = await model.generateContent(prompt);
        const diff = result.response.text();

        return NextResponse.json({
            manualCode: manual.manual_code,
            manualTitle: manual.title,
            currentRevision: manual.current_revision,
            diff,
            generatedAt: new Date().toISOString(),
        });
    } catch {
        return NextResponse.json({ error: "Manual comparison unavailable" }, { status: 503 });
    }
}
