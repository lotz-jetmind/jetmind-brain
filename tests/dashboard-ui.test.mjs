import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as react from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

function load(path, mockDashboard, fetchResponse, reactOverrides = {}) {
    const source = readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
        fileName: path,
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    });
    const dependencies = new Map([
        ["react", {...react, ...reactOverrides}], ["react/jsx-runtime", jsx],
        ["next/link", { default: ({children}) => children }],
        ["next/navigation", { useRouter: () => ({}) }],
        ["next-auth/react", { useSession: () => ({ data: { user: { name: "Test" } }, status: "authenticated" }) }],
        ["@/lib/use-dashboard", { useDashboard: mockDashboard }],
    ]);
    const result = {};
    new Function("require", "exports", "fetch", outputText)(name => {
        if (!dependencies.has(name)) throw new Error("Unmocked import " + name);
        return dependencies.get(name);
    }, result, fetchResponse);
    return result;
}

const stats = {
    platform: { users: 12, orgs: 2, flights: 72, healthScore: 100 },
    safety: { occurrences: 5, highRisk: 0, pendingTriage: 0 },
    audit: { openL1: 0, openL2: 0, overdueFindings: 0, totalAudits: 0 },
    manuals: { totalManuals: 1, outdated: 0, openAmendments: 0 }, brain: { memories: 3 },
};
const page = (file, hook) => renderToStaticMarkup(react.createElement(load(file, hook).default));
const read = (path, body, init = {}) =>
    load("lib/use-dashboard.ts", null, async () => Response.json(body, init)).readDashboard(path, new AbortController().signal);

test("rejects unavailable and malformed statistics", async () => {
    await assert.rejects(read("/api/stats", {}, {status: 503}));
    await assert.rejects(read("/api/stats", {platform: {healthScore: 100}}));
    await assert.rejects(read("/api/tenants/health", [{slug: null}]));
    assert.deepEqual((await read("/api/stats", stats)).data, stats);
});
test("preserves partial status through the client", async () => {
    const result = await read("/api/alerts", [], {headers: {"X-JetMind-Alerts-Incomplete":"2"}});
    assert.equal(result.partial, true);
});
test("keeps a known alert and hides the platform score while a check is unavailable", () => {
    const alert = { id: "open", severity: "HIGH", href: "/safety", title: "Test warning", count: 4, description: "Test" };
    const html = page("app/page.tsx", path => path === "/api/stats" ? {data: stats} : {data: [alert], partial: true});
    assert.match(html, /Test warning/);
    assert.match(html, /Some alert checks failed/);
    assert.doesNotMatch(html, /Platform Health/);
});
test("a complete dashboard can show a score", () => {
    const html = page("app/page.tsx", path => path === "/api/stats" ? {data: stats} : {data: []});
    assert.match(html, /Platform Health 100\/100/);
});
test("an outage is distinct from a genuinely empty organisation list", () => {
    const html = page("app/tenants/page.tsx", () => ({data: null, failed:true}));
    assert.match(html, /Erneut laden/);
    assert.doesNotMatch(html, /Keine Ergebnisse|0 Organisationen/);
    const empty = page("app/tenants/page.tsx", () => ({data: []}));
    assert.match(empty, /Keine Organisationen vorhanden/);
});
for (const name of ["graph", "query"]) {
    test(name + " understands nested stats and handles an outage", () => {
        const nameOfPage = "app/" + name + "/page.tsx";
        const html = page(nameOfPage, () => ({data: stats}));
        assert.doesNotMatch(html, /NaN|\[object Object\]|undefined|61%/);
        assert.match(html, name === "query" ? /91 records/ : /2 tenants/);
        assert.match(page(nameOfPage, () => ({data: null, failed: true})), /statistics unavailable/);
    });
}

test("manual overview labels exact totals separately from bounded display lists", () => {
    const data = {
        summary: {totalManuals:105, outdatedManuals:5, pendingAmendments:5, approvedAmendments:50,
            pendingProposals:5, totalAmendments:55, totalProposals:25},
        manuals: Array.from({length:20},(_,i)=>({id:String(i),code:"SYN-"+i,title:"Synthetic manual",revision:"1",
            status:"Active",compliance:"UP_TO_DATE",chapters:1,amendments:0,effectiveDate:null})),
        recentAmendments: Array.from({length:10},(_,i)=>({id:String(i),proposed_revision:"2",status:"Approved_Live",
            change_classification:"Minor",requires_prior_approval:false,ai_summary_of_changes:null,created_at:"2026-01-01"})),
        proposals: Array.from({length:10},(_,i)=>({id:String(i),regulationRef:"Synthetic proposal",authority:"Synthetic",
            status:"ACCEPTED",proposedAt:"2026-01-01"})),
        needsRevision: [], charts: {},
    };
    // Supply the already-loaded API state; no effect, fetch or real session.
    const manualPage = tab => {
        let state = 0;
        const useState = initial => {
            const index = state++;
            return [index === 0 ? data : index === 1 ? false : index === 8 ? tab : initial, () => {}];
        };
        return renderToStaticMarkup(react.createElement(load("app/manuals/page.tsx", null, undefined, {useState}).default)).replace(/<!--.*?-->/g, "");
    };
    const overview = manualPage("overview");
    assert.match(overview, /Total Manuals/);
    assert.match(overview, /Manuals \(20 of 105 shown\)/);
    assert.match(overview, /Recent Amendments \(6 of 55 shown\)/);
    assert.match(overview, /EASA Proposals \(Platform · 5 of 25 shown\)/);
    assert.match(overview, /Pending EASA Proposals \(Platform\)/);
    assert.doesNotMatch(overview, /All Manuals/);
    assert.match(manualPage("diff"), /Select Manual\s*\(20 of 105 shown\)/);
});
