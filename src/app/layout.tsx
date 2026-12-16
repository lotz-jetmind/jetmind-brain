import type { Metadata } from "next";
import "./globals.css";
import { Providers } from "./providers";

export const metadata: Metadata = {
    title: "Jetmind Brain — AI Intelligence Layer",
    description: "Regulation Knowledge Graph · Safety Intelligence · AI-first compliance",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
    return (
        <html lang="en">
            <body className="bg-[#040608] text-white antialiased">
                <Providers>{children}</Providers>
            </body>
        </html>
    );
}
