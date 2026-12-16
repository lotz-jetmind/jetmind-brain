import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Execute the actual Brain modules with explicit synthetic dependencies only.
// This is a callback/handler contract test, not a real NextAuth cookie/HTTP test.
function load(path, dependencies, names) {
    const source = readFileSync(new URL("../" + path, import.meta.url), "utf8");
    const js = stripTypeScriptTypes(source, { mode: "transform" })
        .replace(/^import (.*?) from "([^"]+)";\s*$/gm, (_, bind, name) => {
            assert.ok(Object.hasOwn(dependencies, name), "Unmocked import " + name);
            return bind.startsWith("{")
                ? "const " + bind + " = deps[" + JSON.stringify(name) + "];"
                : "const " + bind + " = deps[" + JSON.stringify(name) + "].default;";
        })
        .replace(/^export (?=(?:async )?function|const )/gm, "");
    return new Function("deps", js + "\nreturn {" + names.join(",") + "};")(dependencies);
}

const fixture = Object.freeze({
    id: "synthetic-superadmin", email: "synthetic@example.invalid", name: "Synthetic",
    role: "SUPERADMIN", opsRole: "NONE", orgId: "synthetic-org", status: "ACTIVE",
    lockedUntil: null, sessionVersion: 4, hashedPassword: "synthetic-hash",
});
const credentials = { email: fixture.email, password: "synthetic-password" };

function authFixture(account = { ...fixture }) {
    let current = account;
    let readError = false;
    const queries = [];
    const selectRow = (where, select) => {
        if (readError) throw new Error("PRIVATE DB DETAIL");
        if (!current || Object.entries(where).some(([k, v]) => current[k] !== v)) return null;
        return Object.fromEntries(Object.keys(select).map(key => [key, current[key]]));
    };
    const prisma = {
        // Old delegate remains in the mock so the regression tests exercise the
        // exact previous implementation instead of failing on missing methods.
        user: { findUnique: async ({ where, select }) => selectRow(where, select) },
        $queryRaw: async (segments, ...values) => {
            assert.ok(Array.isArray(segments) && segments.raw, "Expected parameterized tagged SQL");
            assert.equal(values.length, 1);
            const sql = segments.join("?");
            queries.push({ sql, values });
            assert.match(sql, /FROM "User"\s+WHERE "(?:id|email)" = \?/);
            const whereKey = /WHERE "(id|email)"/.exec(sql)[1];
            const selected = [...sql.split("FROM")[0].matchAll(/"([^"]+)"/g)].map(m => m[1]);
            assert.ok(selected.includes("sessionVersion"), "Core version must be in the same row snapshot");
            const row = selectRow({ [whereKey]: values[0] }, Object.fromEntries(selected.map(k => [k, true])));
            return row ? [row] : [];
        },
    };
    const { authOptions } = load("src/lib/auth.ts", {
        "next-auth/providers/credentials": { default: options => options },
        "bcryptjs": { default: { compare: async (password, hash) => password === credentials.password && hash === fixture.hashedPassword } },
        "@/lib/prisma": { prisma },
    }, ["authOptions"]);
    const authorize = (input = credentials) => authOptions.providers[0].authorize(input);
    const issue = async () => authOptions.callbacks.jwt({ token: { email: fixture.email }, user: await authorize() });
    const read = token => authOptions.callbacks.jwt({ token: { ...token } });
    const session = token => authOptions.callbacks.session({ session: {}, token });
    return { authorize, issue, read, session, authOptions, queries,
        set: row => { current = row; }, fail: () => { readError = true; } };
}

test("correct active SUPERADMIN account has a current version and explicit organisation", async () => {
    const f = authFixture();
    const user = await f.authorize();
    assert.equal(user.sessionVersion, 4);
    const token = await f.issue();
    assert.equal(token.sessionVersion, 4);
    assert.equal((await f.session(await f.read(token))).user.orgId, fixture.orgId);
    assert.equal(token.role, "SUPERADMIN");
    assert.equal(token.mfaVerified, undefined, "This account fence is not a second-factor verification");
    assert.equal((await f.session(token)).user.sessionVersion, undefined);
    assert.ok(f.queries.some(q => q.sql.includes('"hashedPassword"')));
    assert.ok(f.queries.some(q => q.sql.includes('WHERE "id"') && !q.sql.includes('"hashedPassword"')));
});

for (const [label, change] of Object.entries({
    inactive: { status: "INACTIVE" },
    deleted: { status: "DELETED" },
    unknown: { status: "UNKNOWN" },
    locked: { lockedUntil: new Date(Date.now() + 60_000) },
    wrongRole: { role: "ADMIN", opsRole: "SUPERADMIN" },
    noVersion: { sessionVersion: undefined },
    invalidVersion: { sessionVersion: -1 },
    ambiguousOrg: { orgId: " " },
})) test("password alone cannot admit " + label, async () => {
    assert.equal(await authFixture({ ...fixture, ...change }).authorize(), null);
});

test("valid expired lock and explicit platform scope remain representable", async () => {
    const f = authFixture({ ...fixture, lockedUntil: new Date(Date.now() - 60_000), orgId: null, sessionVersion: 0 });
    const token = await f.issue();
    assert.equal(token.orgId, null);
    assert.equal(token.sessionVersion, 0);
    assert.equal((await f.session(await f.read(token))).user.orgId, null);
});

test("invalid password and unknown user are rejected, email lookup is parameterized", async () => {
    const f = authFixture();
    assert.equal(await f.authorize({ ...credentials, password: "wrong" }), null);
    const email = "x' OR '1'='1@example.invalid";
    assert.equal(await f.authorize({ ...credentials, email }), null);
    const query = f.queries.at(-1);
    assert.deepEqual(query.values, [email.toLowerCase()]);
    assert.ok(!query.sql.includes(email));
});

const invalidated = {
    revoked: { sessionVersion: 5 },
    impossibleFutureVersion: { sessionVersion: 3 },
    orgChanged: { orgId: "other-synthetic-org" },
    demoted: { role: "VIEWER" },
    inactive: { status: "INACTIVE" },
    deleted: { status: "DELETED" },
    locked: { lockedUntil: new Date(Date.now() + 60_000) },
};
for (const [label, change] of Object.entries(invalidated)) test("every session read refuses " + label, async () => {
    const f = authFixture();
    const token = await f.issue();
    f.set({ ...fixture, ...change });
    await assert.rejects(f.read(token));
});

test("password success cannot issue a token if account changes before issuance", async () => {
    const f = authFixture();
    const user = await f.authorize();
    f.set({ ...fixture, sessionVersion: 5 });
    await assert.rejects(f.authOptions.callbacks.jwt({ token: {}, user }));
});

test("removed account, versionless or ambiguous token, and DB failure are not sessions", async () => {
    const f = authFixture();
    const token = await f.issue();
    for (const change of [{ sessionVersion: undefined }, { sessionVersion: NaN }, { role: "VIEWER" },
        { orgId: undefined }, { orgId: " " }, { id: "" }]) {
        await assert.rejects(f.read({ ...token, ...change }));
    }
    f.set(null);
    await assert.rejects(f.read(token));
    f.set({ ...fixture });
    f.fail();
    await assert.rejects(f.read(token), error => !/PRIVATE DB DETAIL/.test(error.message));
    await assert.rejects(f.authorize(), error => !/PRIVATE DB DETAIL/.test(error.message));
});

test("surviving current account snapshot refreshes only descriptive session fields", async () => {
    const f = authFixture();
    const token = await f.issue();
    f.set({ ...fixture, name: "Updated synthetic", opsRole: "SM" });
    const fresh = await f.read(token);
    const session = await f.session(fresh);
    assert.equal(session.user.name, "Updated synthetic");
    assert.equal(session.user.opsRole, "SM");
    assert.equal(session.user.orgId, fixture.orgId);
});

const routes = [
    ["stats", "GET"], ["alerts", "GET"], ["tenants", "GET"], ["tenants/health", "GET"],
    ["safety", "GET"], ["manuals", "GET"], ["memory", "GET"], ["memory", "POST"],
    ["query", "POST"], ["manuals/diff", "POST"],
];
for (const [path, method] of routes) test(method + " " + path + " refuses revoked or invalidated callbacks before DB or model", async () => {
    const f = authFixture();
    const token = await f.issue();
    let dataReads = 0, modelCalls = 0;
    const fakeDelegate = {
        findMany: async () => { dataReads++; return []; },
        groupBy: async () => { dataReads++; return []; },
        count: async () => { dataReads++; return 0; },
        findUnique: async () => { dataReads++; return { manual_code: "SYN", title: "Synthetic", current_revision: "1", chapters: [] }; },
        create: async () => { dataReads++; return { id: "synthetic-note" }; },
    };
    const prisma = new Proxy({ $transaction: arr => Promise.all(arr) }, { get: (a, k) => a[k] ?? fakeDelegate });
    const dependencies = {
        "next/server": { NextResponse: { json: (body, options) => ({ status: options?.status ?? 200, body }) } },
        "next-auth": { getServerSession: async () => {
            // NextAuth v4 contract: failed JWT verification yields a null
            // session. The real cookie/HTTP flow is a separate release test.
            try { return await f.session(await f.read(token)); }
            catch { return null; }
        }},
        "@/lib/auth": { authOptions: f.authOptions },
        "@/lib/prisma": { prisma },
        "@google/generative-ai": { GoogleGenerativeAI: class {
            getGenerativeModel() { return { generateContent: async () => {
                modelCalls++;
                return { response: { text: () => "Synthetic model placeholder" } };
            }}; }
        }},
    };
    const handler = load("src/app/api/" + path + "/route.ts", dependencies, [method])[method];
    const request = { json: async () => ({ question: "flight", topic: "synthetic", summary: "synthetic", manualId: "synthetic-manual", regulationChange: "synthetic change" }) };
    // Valid current synthetic session still passes the existing route gate.
    assert.equal((await handler(request)).status, 200);
    dataReads = modelCalls = 0;
    for (const change of Object.values(invalidated)) {
        f.set({ ...fixture, ...change });
        assert.equal((await handler(request)).status, 401);
        assert.equal(dataReads + modelCalls, 0);
    }
    f.set(null);
    assert.equal((await handler(request)).status, 401);
    f.set({ ...fixture });
    f.fail();
    assert.equal((await handler(request)).status, 401);
    assert.equal(dataReads + modelCalls, 0);
});
