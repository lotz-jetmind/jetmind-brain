"use client";
import { useEffect, useState } from "react";
import type { Alert } from "@/app/api/alerts/route";
import type { TenantHealth } from "@/app/api/tenants/health/route";

type PlatformStats = {
    platform: { users: number; orgs: number; flights: number; healthScore: number };
    safety: { occurrences: number; highRisk: number; pendingTriage: number };
    audit: { openL1: number; openL2: number; overdueFindings: number; totalAudits: number };
    manuals: { totalManuals: number; outdatedManuals: number; openAmendments: number };
    brain: { memories: number };
};

type Payload = {
    "/api/stats": PlatformStats;
    "/api/alerts": Alert[];
    "/api/tenants/health": TenantHealth[];
};

type Endpoint = keyof Payload;

export async function readDashboard<K extends Endpoint>(path: K, signal: AbortSignal) {
    const response = await fetch(path, { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Dashboard unavailable");
    const data = await response.json();
    if (path === "/api/stats") {
        const counts = [
            data?.platform?.users, data?.platform?.orgs, data?.platform?.flights, data?.platform?.healthScore,
            data?.safety?.occurrences, data?.safety?.highRisk, data?.safety?.pendingTriage,
            data?.audit?.openL1, data?.audit?.openL2, data?.audit?.overdueFindings, data?.brain?.memories,
        ];
        if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) || data.platform.healthScore > 100) {
            throw new Error("Incomplete platform statistics");
        }
    } else if (!Array.isArray(data)) {
        throw new Error("Invalid dashboard response");
    } else if (path === "/api/tenants/health" && !data.every(t =>
        typeof t?.name === "string" && typeof t.slug === "string" && Number.isFinite(t.healthScore)
        && t.findings && t.occurrences && t.manuals && ["HEALTHY", "AT_RISK", "CRITICAL"].includes(t.healthLabel)
    )) {
        throw new Error("Incomplete tenant data");
    }
    return { data: data as Payload[K], partial: response.headers.has("X-JetMind-Alerts-Incomplete") };
}

export function useDashboard<K extends Endpoint>(path: K, enabled: boolean) {
    const [result, setResult] = useState<{ data: Payload[K]; partial: boolean } | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        setFailed(false);
        setResult(null);
        if (!enabled) return;
        const request = new AbortController();
        readDashboard(path, request.signal).then(value => {
            if (!request.signal.aborted) setResult(value);
        }).catch(() => {
            if (!request.signal.aborted) setFailed(true);
        });
        return () => request.abort();
    }, [path, enabled, attempt]);
    return {
        data: enabled ? result?.data ?? null : null,
        partial: result?.partial ?? false, failed, loading: !result && !failed,
        retry: () => setAttempt(n => n + 1),
    };
}
