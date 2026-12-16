/**
 * src/lib/auth.ts — Brain app auth (Core account database)
 *
 * Access gate: Only current SUPERADMIN accounts can access Brain.
 * A shared secret alone does not establish a shared session across hosts.
 *
 * RELEASE BLOCKER: the existing standalone credential flow does not verify
 * Core's required second factor. This change only hardens account status,
 * locking, tenant scope and session revocation. Do not deploy it as a complete
 * authentication solution.
 */
import CredentialsProvider from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import type { NextAuthOptions } from "next-auth";

declare module "next-auth" {
    interface User {
        role: string;
        opsRole: string;
        orgId: string | null;
        sessionVersion: number;
    }
    interface Session {
        user: {
            id:        string;
            email:     string;
            name:      string | null;
            role:      string;
            opsRole:   string;
            orgId:     string | null;
        };
    }
}

declare module "next-auth/jwt" {
    interface JWT {
        id:        string;
        role:      string;
        opsRole:   string;
        orgId:     string | null;
        sessionVersion?: number; // Older Brain tokens have no version.
    }
}

type AccountFence = {
    id: string;
    email: string;
    name: string | null;
    role: string;
    opsRole: string;
    orgId: string | null;
    status: string;
    lockedUntil: Date | null;
    sessionVersion: number;
};
type CredentialRow = AccountFence & { hashedPassword: string | null };

function validVersion(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validOrg(value: unknown): value is string | null {
    return value === null || (typeof value === "string" && value.trim().length > 0);
}

function usableAccount<T extends AccountFence>(account: T | undefined): account is T {
    return !!account && typeof account.id === "string" && account.id.trim().length > 0
        && account.role === "SUPERADMIN" && account.status === "ACTIVE"
        && validVersion(account.sessionVersion) && validOrg(account.orgId)
        && (account.lockedUntil === null || (account.lockedUntil instanceof Date
            && Number.isFinite(account.lockedUntil.getTime()) && account.lockedUntil.getTime() <= Date.now()));
}

// Core owns the schema/migrations. Its User.sessionVersion is not yet in
// Brain's tracked generated Prisma client. Select fixed, quoted columns with
// a parameterized tagged query so role, tenant, status, lock and version come
// from one snapshot. Missing column or any DB failure must not grant access.
async function readCredential(email: string): Promise<CredentialRow | undefined> {
    try {
        const [account] = await prisma.$queryRaw<CredentialRow[]>`
            SELECT "id", "email", "name", "role", "opsRole", "orgId",
                   "status", "lockedUntil", "sessionVersion", "hashedPassword"
            FROM "User" WHERE "email" = ${email} LIMIT 1
        `;
        return account;
    } catch {
        throw new Error("Authentication unavailable");
    }
}

async function readAccount(id: string): Promise<AccountFence | undefined> {
    try {
        const [account] = await prisma.$queryRaw<AccountFence[]>`
            SELECT "id", "email", "name", "role", "opsRole", "orgId",
                   "status", "lockedUntil", "sessionVersion"
            FROM "User" WHERE "id" = ${id} LIMIT 1
        `;
        return account;
    } catch {
        throw new Error("Session unavailable");
    }
}

export const authOptions: NextAuthOptions = {
    // Must trust host for multi-domain setup
    ...({ trustHost: true } as object),

    session: { strategy: "jwt", maxAge: 8 * 60 * 60 },
    secret: process.env.NEXTAUTH_SECRET,

    pages: {
        signIn: "/login",
        error:  "/login",
    },

    providers: [
        CredentialsProvider({
            name: "credentials",
            credentials: {
                email:    { label: "Email",    type: "email" },
                password: { label: "Password", type: "password" },
            },
            async authorize(credentials) {
                if (!credentials?.email || !credentials?.password) return null;

                const user = await readCredential(credentials.email.toLowerCase());
                if (!usableAccount(user) || !user.hashedPassword) return null;
                const valid = await bcrypt.compare(credentials.password, user.hashedPassword);
                if (!valid) return null;

                // Existing standalone credential flow; second-factor verification
                // is a separate release blocker, not supplied by this fence.

                return {
                    id:        user.id,
                    email:     user.email,
                    name:      user.name,
                    role:      user.role,
                    opsRole:   user.opsRole ?? "NONE",
                    orgId:     user.orgId,
                    sessionVersion: user.sessionVersion,
                };
            },
        }),
    ],

    callbacks: {
        async jwt({ token, user }) {
            // Validate on issuance AND every session read. Never upgrade an old
            // token to a new role, organisation or version after a revocation.
            const issued = user ?? token;
            if (typeof issued.id !== "string" || !issued.id.trim()
                || issued.role !== "SUPERADMIN" || !validOrg(issued.orgId)
                || !validVersion(issued.sessionVersion)) {
                throw new Error("Session invalid");
            }
            const current = await readAccount(issued.id);
            if (!usableAccount(current) || current.id !== issued.id
                || current.orgId !== issued.orgId
                || current.sessionVersion !== issued.sessionVersion) {
                throw new Error("Session invalid");
            }

            token.id             = current.id;
            token.email          = current.email;
            token.name           = current.name;
            token.role           = current.role;
            token.opsRole        = current.opsRole ?? "NONE";
            token.orgId          = current.orgId;
            token.sessionVersion = current.sessionVersion;
            return token;
        },
        async session({ session, token }) {
            session.user = {
                id:      token.id,
                email:   token.email ?? "",
                name:    token.name ?? null,
                role:    token.role,
                opsRole: token.opsRole,
                orgId:   token.orgId,
            };
            return session;
        },
    },
};
