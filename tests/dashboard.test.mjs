import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { NextResponse } from "next/server.js";

// Execute the actual route handlers with only four known imports. No database,
// NextAuth instance, environment files or network required.
function route(path, prisma, user = { role: "SUPERADMIN" }) {
    const source = readFileSync(new URL("../src/app/api/" + path + "/route.ts", import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const dependencies = new Map([
        ["next/server", { NextResponse }],
        ["next-auth", { getServerSession: async () => ({ user }) }],
        ["@/lib/auth", { authOptions: {} }],
        ["@/lib/prisma", { prisma }],
    ]);
    const result = {};
    new Function("require", "exports", "console", outputText)(name => {
        if (!dependencies.has(name)) throw new Error("Unmocked import " + name);
        return dependencies.get(name);
    }, result, { error() {} });
    return result.GET;
}

function fixtures(fail = -1) {
    let count = 0;
    const read = async value => {
        if (++count === fail) throw new Error("PRIVATE DB DETAIL");
        return value;
    };
    const grouped = { groupBy: () => read([]), count: () => read(0) };
    return {
        user: { count: () => read(12) },
        organization: {
            findMany: () => read([{ id: "org-1", name: "One", slug: null, _count: {users: 3} }]),
            count: () => read(1),
        },
        flight: { count: () => read(24) },
        sys_brain_memory: grouped, mod1_occurrences: grouped, sqms_Finding: grouped,
        doc_manuals: grouped, sqms_Audit: grouped, mod9_10_amendments: grouped,
    };
}

for (const [path, queries] of [["tenants/health", 10], ["stats", 14], ["tenants", 1]]) {
    for (let fail = 1; fail <= queries; fail++) {
        test(path + " rejects missing query " + fail, async () => {
            const response = await route(path, fixtures(fail))();
            assert.equal(response.status, 503);
            assert.deepEqual(await response.json(), { error: "DATA_UNAVAILABLE" });
        });
    }
}
for (const path of ["tenants/health", "stats", "alerts", "tenants"]) {
    test(path + " requires a valid session", async () => {
        assert.equal((await route(path, {}, null)()).status, 401);
        assert.equal((await route(path, {}, {role: "VIEWER"})()).status, 403);
    });
}
test("genuinely empty groups are allowed and a missing slug is safe", async () => {
    const response = await route("tenants/health", fixtures())();
    assert.equal(response.status, 200);
    const [org] = await response.json();
    assert.equal(org.slug, "");
    assert.equal(org.healthScore, 100);
    assert.equal(org.healthLabel, "HEALTHY");
});
test("groups are matched by organisation before ranking", async () => {
    const db = fixtures();
    db.organization.findMany = async () => ["A","B"].map(id => ({id, name: id, slug: id, _count: {users: 4}}));
    db.sqms_Finding = { groupBy: async ({where}) => where.severity === "LEVEL1" ? [{ orgId: "B", _count: {id: 3} }] : [] };
    const orgs = await (await route("tenants/health", db)()).json();
    assert.deepEqual(orgs.map(t => [t.orgId, t.healthScore, t.healthLabel]), [["B",40,"CRITICAL"],["A",100,"HEALTHY"]]);
});
test("real statistics use the organization delegate and retain the response shape", async () => {
    const response = await route("stats", fixtures())();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).platform, { users: 12, orgs: 1, flights: 24, healthScore: 100 });
});
for (let fail = 1; fail <= 5; fail++) {
    test("alert source " + fail + " failing keeps other warnings visible", async () => {
        const db = fixtures();
        let calls = 0;
        const source = {count: async () => {
            if (++calls === fail) throw new Error("PRIVATE DB DETAIL");
            return 7;
        }};
        db.sqms_Finding = db.mod1_occurrences = db.doc_manuals = source;
        const response = await route("alerts", db)();
        assert.equal(response.headers.get("X-JetMind-Alerts-Incomplete"), "1");
        assert.equal((await response.json()).length, 4);
    });
}
test("total failure is distinct from a genuinely empty alert list", async () => {
    const db = fixtures();
    const empty = await route("alerts", db)();
    assert.deepEqual(await empty.json(), []);
    assert.equal(empty.headers.has("X-JetMind-Alerts-Incomplete"), false);
    const broken = { count: async () => { throw new Error("PRIVATE DB DETAIL"); } };
    db.sqms_Finding = db.mod1_occurrences = db.doc_manuals = broken;
    const response = await route("alerts", db)();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "DATA_UNAVAILABLE" });
});
