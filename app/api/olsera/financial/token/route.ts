import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSupervisor } from "@/lib/auth";
import { NO_CACHE_HEADERS } from "@/lib/no-cache";
import { testOlseraFinancialToken } from "@/lib/olsera-financial-client";
import {
  getOlseraFinancialTokenMetadata,
  renewOlseraFinancialToken,
  saveManualOlseraFinancialToken,
} from "@/lib/olsera-financial-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("renew-now"),
  }),
  z.object({
    action: z.literal("test-and-save"),
    accessToken: z.string().trim().min(20, "Token akses tidak valid."),
    refreshToken: z.string().trim().optional(),
  }),
]);

export async function GET() {
  try {
    await requireSupervisor();
    const metadata = await getOlseraFinancialTokenMetadata();
    return NextResponse.json({ token: metadata }, { headers: NO_CACHE_HEADERS });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("[olsera:financial:token] GET failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Gagal membaca status akses Olsera." }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireSupervisor();
    const body = postSchema.parse(await request.json());

    if (body.action === "renew-now") {
      const result = await renewOlseraFinancialToken({ force: true });
      const metadata = await getOlseraFinancialTokenMetadata();
      return NextResponse.json(
        { ok: result.ok, result, token: metadata },
        { status: result.ok ? 200 : 422, headers: NO_CACHE_HEADERS },
      );
    }

    const liveCheck = await testOlseraFinancialToken(body.accessToken);
    if (!liveCheck.ok) {
      return NextResponse.json(
        { ok: false, error: liveCheck.message, status: liveCheck.status },
        { status: 422, headers: NO_CACHE_HEADERS },
      );
    }

    const saved = await saveManualOlseraFinancialToken({
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      updatedBy: user.email,
    });
    const metadata = await getOlseraFinancialTokenMetadata();
    return NextResponse.json(
      { ok: true, saved, token: metadata },
      { status: 200, headers: NO_CACHE_HEADERS },
    );
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { ok: false, error: error.issues[0]?.message || "Payload tidak valid." },
        { status: 400, headers: NO_CACHE_HEADERS },
      );
    }
    console.error("[olsera:financial:token] POST failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ ok: false, error: "Gagal memperbarui akses Olsera." }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
