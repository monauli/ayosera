import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { requireModule } from "@/lib/auth";
import { cellValue } from "@/lib/xlsx-cell";
import { addonImportLockPeriods, parseRacketAddonRows } from "@/lib/ayo-racket-addon-import";
import { collections, withMongo } from "@/lib/mongodb";
import { saveRacketAddonImport } from "@/lib/ayo-racket-addon-store";
import { NO_CACHE_HEADERS } from "@/lib/no-cache";
import { currentStoreId } from "@/lib/olsera-store-id";
import { assertOmzetPeriodNotLocked, OmzetPeriodLockError } from "@/lib/reconciliation-omzet-period-lock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 10 * 1024 * 1024;

export async function POST(request: Request) {
  try {
    const user = await requireModule("transaksi");
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) {
      return NextResponse.json({ error: "Berkas Excel add-on wajib diisi." }, { status: 400, headers: NO_CACHE_HEADERS });
    }
    if (file.size > MAX_BYTES || !file.name.toLowerCase().endsWith(".xlsx")) {
      return NextResponse.json({ error: "Berkas harus .xlsx dan maksimal 10 MB." }, { status: 400, headers: NO_CACHE_HEADERS });
    }

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await file.arrayBuffer());
    const worksheet = workbook.worksheets[0];
    if (!worksheet) return NextResponse.json({ error: "Sheet Excel tidak ditemukan." }, { status: 400, headers: NO_CACHE_HEADERS });
    const rows: unknown[][] = [];
    worksheet.eachRow({ includeEmpty: true }, (row) => {
      rows.push(Array.from({ length: worksheet.columnCount }, (_, index) => cellValue(row.getCell(index + 1))));
    });

    const parsed = parseRacketAddonRows(rows);
    if (!parsed.headerFound) {
      return NextResponse.json({ error: "Kolom Booking ID dan Sewa Raket Add On tidak ditemukan." }, { status: 400, headers: NO_CACHE_HEADERS });
    }
    if (parsed.rows.length === 0) {
      return NextResponse.json({ error: "Tidak ada baris booking yang bisa diimpor." }, { status: 400, headers: NO_CACHE_HEADERS });
    }

    const storeId = currentStoreId();
    // Kunci periode dicek dari SEMUA baris (nilai 0 pun bisa menimpa add-on lama), memakai
    // tanggal berkas + tanggal booking tersimpan + tanggal add-on lama, bukan tanggal berkas saja.
    const bookingIds = parsed.rows.map((row) => row.bookingId);
    const { storedBookingDates, existingAddonDates } = await withMongo(async () => {
      const { bookings, ayoRacketAddons } = await collections();
      const [bookingDocs, addonDocs] = await Promise.all([
        bookings.find({ booking_id: { $in: bookingIds } }, { projection: { booking_id: 1, date: 1 } }).toArray(),
        ayoRacketAddons.find({ storeId, bookingId: { $in: bookingIds } }, { projection: { bookingId: 1, date: 1 } }).toArray(),
      ]);
      return {
        storedBookingDates: new Map(bookingDocs.map((doc) => [String(doc.booking_id), String(doc.date || "")])),
        existingAddonDates: new Map(addonDocs.map((doc) => [String(doc.bookingId), String(doc.date || "")])),
      };
    });
    const lockCheck = addonImportLockPeriods(parsed.rows, storedBookingDates, existingAddonDates);
    if (lockCheck.undatedBookingIds.length) {
      return NextResponse.json(
        { error: `Tanggal booking tidak diketahui untuk ${lockCheck.undatedBookingIds.length} baris (mis. ${lockCheck.undatedBookingIds.slice(0, 3).join(", ")}). Sertakan kolom Date of Booking.` },
        { status: 400, headers: NO_CACHE_HEADERS },
      );
    }
    for (const period of lockCheck.periods) {
      await assertOmzetPeriodNotLocked(storeId, period);
    }

    await saveRacketAddonImport({ rows: parsed.rows, sourceFileName: file.name, importedBy: user.email });
    return NextResponse.json({
      data: {
        fileName: file.name,
        rowsImported: parsed.rows.length,
        addonCount: parsed.addonCount,
        totalAmount: parsed.totalAmount,
        periods: parsed.periods,
      },
    }, { status: 201, headers: NO_CACHE_HEADERS });
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof OmzetPeriodLockError) {
      return NextResponse.json({ error: error.message }, { status: 423, headers: NO_CACHE_HEADERS });
    }
    const reason = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: `Import add-on gagal: ${reason}` }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
