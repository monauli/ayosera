import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { toNextJsHandler } from "better-auth/next-js";

const handler = toNextJsHandler(auth);

const BLOCKED_PUBLIC_AUTH_PREFIXES = [
  "/api/auth/sign-up",
  "/api/auth/sign-in",
];

function isBlockedPublicAuthPath(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Path ter-encode tidak valid pada endpoint autentikasi -> tolak fail-closed.
    return true;
  }
  const normalized = decoded.toLowerCase().replace(/\/+/g, "/").replace(/\/+$/, "");
  return BLOCKED_PUBLIC_AUTH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

export async function GET(request: Request) {
  const pathname = new URL(request.url).pathname;
  if (isBlockedPublicAuthPath(pathname)) {
    return NextResponse.json(
      { error: "Endpoint autentikasi ini dinonaktifkan. Gunakan halaman login resmi." },
      { status: 403 },
    );
  }
  return handler.GET(request);
}

export async function POST(request: Request) {
  const pathname = new URL(request.url).pathname;
  if (isBlockedPublicAuthPath(pathname)) {
    return NextResponse.json(
      { error: "Pendaftaran publik dan login langsung dinonaktifkan. Gunakan halaman login resmi." },
      { status: 403 },
    );
  }
  return handler.POST(request);
}
