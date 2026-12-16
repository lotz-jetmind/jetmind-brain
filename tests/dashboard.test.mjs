import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { NextResponse } from "next/server.js";

// Execute the actual route handlers with explicit test dependencies. No database,
// NextAuth instance, environment files or network required.
function route(path, prisma, user = { role: "SUPERADMIN" }, method = "GET", ai = null) {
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
    if (ai) dependencies.set("@google/generative-ai", ai);
    const result = {};
    new Function("require", "exports", "console", outputText)(name => {
        if (!dependencies.has(name)) throw new Error("Unmocked import " + name);
        return dependencies.get(name);
    }, result, { error() {} });
    return result[method];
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

function safetyData() {
    const capCounts = [];
    const calls = [];
    const db = {
        $transaction: async (items, options) => {
            assert.equal(options.isolationLevel, "RepeatableRead");
            assert.equal(items.length, 7);
            return Promise.all(items);
        },
        mod1_occurrences: {
            groupBy: () => [
                { status: "Active_Hazard", riskLevel: "HIGH", flight_phase: "Taxi", final_adrep_category: "A", ai_adrep_category: "B", _count: {_all: 202} },
                { status: "Pending_Triage", flight_phase: "Taxi", ai_adrep_category: "A", _count: {_all: 9} },
            ],
            findMany: q => {
                calls.push(q);
                const now = q.where.event_datetime_utc.lte;
                return [0,7,9,30,31].map(n => ({event_datetime_utc: new Date(+now - n * 86400000)}));
            },
        },
        mod2_risk_assessments: { count: () => 139 },
        mod2_cap_tasks: { count: q => { capCounts.push(q.where); return q.where.due_date_utc ? 103 : 110; } },
        defect: {
            count: () => 217,
            groupBy: () => [{ ataChapter: "21", _count: {_all: 217} }],
        },
    };
    return { db, calls, capCounts };
}
test("safety counts beyond the old limits and keeps verified tasks closed", async () => {
    const {db, calls, capCounts} = safetyData();
    const response = await route("safety", db)();
    assert.equal(response.status, 200);
    const {summary, charts} = await response.json();
    assert.deepEqual(summary, {
        total:211, last30:4, last7:2, highRisk:202, trendPct:100,
        activeHazards:202, pendingTriage:9, openCapTasks:110, overdueCap:103, openDefects:217, riskAssessments:139,
    });
    assert.equal(calls[0].take, undefined);
    assert.deepEqual(calls[0].select, {event_datetime_utc: true});
    assert.equal(capCounts.length, 2);
    for (const where of capCounts) assert.deepEqual(where.status.notIn, ["Closed_Verified", "Closed"]);
    assert.deepEqual(charts.byCategory, [["A",211]]);
    assert.equal(charts.timeline.length, 6);
    assert.equal(charts.timeline.reduce((n, [,v]) => n+v, 0), 5);
});
test("missing baseline is not a stable trend", async () => {
    const {db} = safetyData();
    db.mod1_occurrences.findMany = ({where}) => [{event_datetime_utc: where.event_datetime_utc.lte}];
    assert.equal((await (await route("safety", db)()).json()).summary.trendPct, null);
});
test("safety rejects a partial snapshot and a non-admin", async () => {
    const {db} = safetyData();
    db.defect.count = () => Promise.reject(new Error("PRIVATE DB DETAIL"));
    const response = await route("safety", db)();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {error: "DATA_UNAVAILABLE"});
    assert.equal((await route("safety", {}, { role: "VIEWER" })()).status, 403);
});

for (const orgId of ["zza", null]) {
    test("memory uses session scope for reads and writes " + orgId, async () => {
        let read, write;
        const db = { sys_brain_memory: {
            findMany: async q => { read = q; return []; },
            create: async q => { write = q; return {id: "created"}; },
        }};
        const session = {role:"SUPERADMIN", orgId};
        assert.equal((await route("memory",db,session)()).status, 200);
        assert.equal(read.where.orgId, orgId);
        assert.equal(read.where.OR[0].expires_at, null);
        assert.ok(read.where.OR[1].expires_at.gt instanceof Date);
        const save = route("memory", db, session, "POST");
        const response = await save({json: async() => ({topic:"  Note ", summary:"Test", orgId:"zzb", rawData:null})});
        assert.equal(response.status, 200);
        assert.equal(write.data.orgId, orgId);
        assert.equal(write.data.topic, "Note");
        assert.ok(!("raw_data" in write.data));
        assert.ok(!("raw_data" in write.select));
    });
}
for (const method of ["GET","POST"]) {
    test("memory rejects missing sessions, roles and ambiguous scope for " + method, async () => {
        for (const [user, code] of [[null,401],[{role:"VIEWER",orgId:"a"},403],[{role:"SUPERADMIN"},403],[{role:"SUPERADMIN",orgId:" "},403]]) {
            assert.equal((await route("memory",{},user,method)()).status,code);
        }
    });
}
test("memory differentiates load failure from a valid empty result", async () => {
    const session = { role:"SUPERADMIN", orgId:"a" };
    const response = await route("memory",{sys_brain_memory:{findMany:async()=>{throw new Error("PRIVATE DB DETAIL");}}},session)();
    assert.equal(response.status,503);
    assert.doesNotMatch(await response.text(),/PRIVATE DB DETAIL/);
    const save = route("memory",{},session,"POST");
    for (const body of [null, {topic:" ", summary:"x"}, {topic:"test",summary:3}, {topic:"t",summary:"x",rawData:[1]}]) {
        assert.equal((await save({json:async()=>body})).status,400);
    }
});

function simulation() {
    const prompts = [];
    const ai = { GoogleGenerativeAI: class {
        getGenerativeModel(options) {
            return { generateContent: async input => {
                prompts.push([options.systemInstruction,input].join("\n"));
                return { response: {text:()=>"Draft"} };
            }};
        }
    }};
    const select = {};
    const groups = {};
    const db = Object.fromEntries(["sqms_Finding","defect","flight","organization","user","aircraft","mod1_occurrences","doc_manuals","mod9_10_amendments","sqms_AmendmentProposal"].map(name => [name, {
        findMany: async query => {
            if (name === "doc_manuals" && query.where?.compliance_status) select.manualsNeedingRevision = query;
            else select[name] = query;
            return [];
        },
        groupBy: async query => { groups[name] = query; return []; },
    }]));
    db.$transaction = async queries => Promise.all(queries);
    db.doc_manuals.findUnique = async q => {
        select.manual=q;
        return {manual_code:"TEST", title:"Testing", current_revision:"1",chapters:[{chapter_number:"1",title:"Test chapter"}]};
    };
    return {db, select, groups, prompts, ai};
}
const admin = {role:"SUPERADMIN", orgId:"zza"};
const input = {question:"Findings CAPA Defect flights organisations users aircraft safety manuals"};
const request = body => ({ json: async () => body });
test("scoped context uses the correct relation for each topic and omits private fields", async () => {
    const {db, select, prompts, ai}=simulation();
    const res=await route("query",db,admin,"POST",ai)(request(input));
    assert.equal(res.status,200);
    assert.equal((await res.json()).context.length,8);
    assert.equal(prompts.length,1);
    for(const name of ["sqms_Finding","flight","user","aircraft","mod1_occurrences","doc_manuals"]) {
        assert.deepEqual(select[name].where, {orgId:"zza"});
    }
    assert.deepEqual(select.flight.select.legs.where,{orgId:"zza"});
    assert.deepEqual(select.organization.where,{id:"zza"});
    assert.deepEqual(select.defect.where,{aircraft:{orgId:"zza"}});
    assert.doesNotMatch(JSON.stringify(select), /description_raw|reporter_user_id|email|hashedPassword|assignee/);
});
test("failed data collection stops before asking the model", async () => {
    const {db, prompts, ai}=simulation();
    db.defect.findMany=async()=>{throw new Error("PRIVATE DB DETAIL");};
    const res=await route("query",db,admin,"POST",ai)(request(input));
    assert.equal(res.status,503);
    assert.doesNotMatch(await res.text(), /PRIVATE DB DETAIL/);
    assert.equal(prompts.length,0);
});
test("manual overview, amendments and comparison share the session scope", async () => {
    const {db,select,ai,prompts}=simulation();
    assert.equal((await route("manuals",db,admin)()).status,200);
    assert.deepEqual(select.doc_manuals.where,{orgId:"zza"});
    assert.deepEqual(select.mod9_10_amendments.where,{manual:{orgId:"zza"}});
    const post=route("manuals/diff",db,admin,"POST",ai);
    const res=await post(request({manualId:"test",orgId:"zzb",regulationChange:"Trial"}));
    assert.equal(res.status,200);
    assert.deepEqual(select.manual.where,{id:"test",orgId:"zza"});
    assert.deepEqual(select.manual.select.chapters.select,{chapter_number:true,title:true});
    assert.match(prompts[0],/Test chapter/);
    assert.match(prompts[0],/Erfinde keinen Alttext/);
    db.doc_manuals.findUnique=async()=>null;
    assert.equal((await post(request({manualId:"other",regulationChange:"Trial"}))).status,404);
    assert.equal(prompts.length,1);
});
for (const path of ["query","manuals/diff"]) {
    test(path+" rejects ambiguous access and malformed input before inference",async()=>{
        const {db,ai,prompts}=simulation();
        for(const user of [{role:"SUPERADMIN"},{role:"SUPERADMIN",orgId:""},{role:"VIEWER",orgId:"zza"}]) {
            assert.equal((await route(path,db,user,"POST",ai)(request(input))).status,403);
        }
        const res=await route(path,db,admin,"POST",ai)(request({question:55,manualId:42}));
        assert.equal(res.status,400);
        assert.equal(prompts.length,0);
    });
}

function manualInventory({ empty = false, fail = null } = {}) {
    const orgs = ["zza", "zzb"];
    const manualRows = orgs.flatMap((id, orgIndex) => Array.from({length: orgIndex ? 4 : 105}, (_, i) => ({
        id: id + "-manual-" + i, orgId: id, manual_code: (orgIndex ? "B" : "A") + "-" + String(i).padStart(3,"0"),
        title: "Synthetic manual " + i, current_revision: "1",
        status: (orgIndex ? i === 3 : i >= 100) ? "Drafting" : "Active",
        compliance_status: (orgIndex ? i === 3 : i >= 100) ? "OUTDATED" : "UP_TO_DATE",
        current_effective_date_utc: null, _count: { chapters: 1, amendments: 0 },
    })));
    const amendmentRows = orgs.flatMap((id, orgIndex) => Array.from({length: orgIndex ? 3 : 55}, (_, i) => ({
        id: id + "-amend-" + i, manual: { orgId: id }, proposed_revision: "2",
        status: orgIndex ? ["Draft_Editing", "Rejected", "Approved_Live"][i] :
            i < 3 ? "Draft_Editing" : i < 5 ? "Quarantine_Awaiting_LBA" : "Approved_Live",
        created_at: new Date(Date.UTC(2026, 0, 1 + i)),
    })));
    const proposalRows = Array.from({length:25}, (_,i) => ({
        id: "proposal-" + i, regulationRef: "Synthetic reference " + i,
        status: i < 5 ? "PENDING" : "ACCEPTED", proposedAt: new Date(Date.UTC(2026, 0, 1 + i)),
    }));
    const calls = [];
    let snapshot;
    const scoped = (rows, where = {}) => rows.filter(row =>
        (!where.orgId || row.orgId === where.orgId)
        && (!where.manual?.orgId || row.manual?.orgId === where.manual.orgId)
        && (!where.compliance_status?.not || row.compliance_status !== where.compliance_status.not));
    function delegate(name, rows) {
        const input = empty ? [] : rows;
        const read = (method, query) => {
            calls.push([name,method,query]);
            if (fail === name + "." + method) throw new Error("PRIVATE DB DETAIL");
            return scoped(input, query.where);
        };
        return {
            findMany: async query => {
                const result = [...read("findMany", query)];
                const order = Array.isArray(query.orderBy) ? query.orderBy : [query.orderBy];
                result.sort((a,b) => {
                    for (const fields of order) for (const [key, direction] of Object.entries(fields || {})) {
                        if (a[key] < b[key]) return direction === "asc" ? -1 : 1;
                        if (a[key] > b[key]) return direction === "asc" ? 1 : -1;
                    }
                    return 0;
                });
                return result.slice(0, query.take);
            },
            groupBy: async query => {
                const result = new Map();
                for (const row of read("groupBy", query)) {
                    const fields = Object.fromEntries(query.by.map(key => [key,row[key]]));
                    const key = JSON.stringify(fields);
                    const group = result.get(key) ?? {...fields, _count: {_all:0}};
                    group._count._all++;
                    result.set(key, group);
                }
                return [...result.values()];
            },
        };
    }
    const db = {
        doc_manuals: delegate("manuals",manualRows),
        mod9_10_amendments: delegate("amendments",amendmentRows),
        sqms_AmendmentProposal: delegate("proposals",proposalRows),
        $transaction: async (queries, options) => {
            snapshot = { reads:queries.length, isolation:options.isolationLevel };
            return Promise.all(queries);
        },
    };
    return { db, calls, snapshot: () => snapshot };
}

test("manual overview totals include every scoped record beyond old list limits", async () => {
    const {db,calls,snapshot}=manualInventory();
    const response=await route("manuals",db,{role:"SUPERADMIN",orgId:"zza"})();
    assert.equal(response.status,200);
    const data=await response.json();
    assert.deepEqual(data.summary, {totalManuals:105, outdatedManuals:5,
        pendingAmendments:5, approvedAmendments:50, pendingProposals:5,
        totalAmendments:55, totalProposals:25});
    assert.deepEqual(data.charts.manualByStatus, [["Active",100],["Drafting",5]]);
    assert.deepEqual(data.charts.manualByCompliance, [["UP_TO_DATE",100],["OUTDATED",5]]);
    assert.deepEqual(data.charts.amendmentByStatus, [["Approved_Live",50],["Draft_Editing",3],["Quarantine_Awaiting_LBA",2]]);
    assert.equal(data.manuals.length,20);
    assert.ok(data.manuals.every(m=>m.id.startsWith("zza-")));
    assert.equal(data.recentAmendments.length,10);
    assert.ok(data.recentAmendments.every(m=>m.id.startsWith("zza-")));
    assert.equal(data.proposals.length,10);
    assert.equal(data.needsRevision.length,5);
    assert.ok(data.needsRevision.every(m=>m.orgId==="zza" && m.status==="OUTDATED"));
    assert.deepEqual(snapshot(),{reads:7,isolation:"RepeatableRead"});
    for(const [name,method,q] of calls) {
        if (name === "manuals") assert.equal(q.where.orgId,"zza");
        if (name === "amendments") assert.deepEqual(q.where,{manual:{orgId:"zza"}});
        if (name === "proposals") assert.ok(!q.where || !Object.keys(q.where).length);
        if (method === "groupBy") assert.equal(q.take,undefined);
        if (method === "findMany") assert.equal(q.take, name === "manuals" && !q.where.compliance_status ? 20 : 10);
    }
    assert.ok(calls.some(([name,method,q])=>name==="manuals" && method==="findMany" && q.where.compliance_status?.not==="UP_TO_DATE"));
});

test("explicit platform scope retains all operator totals and global proposals", async () => {
    const {db}=manualInventory();
    const response=await route("manuals",db,{role:"SUPERADMIN",orgId:null})();
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).summary,{
        totalManuals:109, outdatedManuals:6, pendingAmendments:6,
        approvedAmendments:51, pendingProposals:5, totalAmendments:58, totalProposals:25,
    });
});

for (const fail of ["manuals.groupBy","amendments.groupBy","proposals.groupBy","manuals.findMany"]) {
    test("manual totals fail closed when " + fail + " is unavailable", async () => {
        const response=await route("manuals",manualInventory({fail}).db,{role:"SUPERADMIN",orgId:"zza"})();
        assert.equal(response.status,503);
        assert.deepEqual(await response.json(),{error:"Manual data unavailable"});
    });
}

test("an empty manual snapshot is valid, ambiguous or non-admin scope is refused", async () => {
    const response=await route("manuals",manualInventory({empty:true}).db,{role:"SUPERADMIN",orgId:"zza"})();
    assert.equal(response.status,200);
    const data=await response.json();
    assert.ok(Object.values(data.summary).every(n=>n===0));
    assert.deepEqual(data.manuals,[]);
    for (const [user,code] of [[null,401],[{role:"VIEWER",orgId:"zza"},403],[{role:"SUPERADMIN"},403],[{role:"SUPERADMIN",orgId:" "},403]]) {
        assert.equal((await route("manuals",{},user)()).status,code);
    }
});
