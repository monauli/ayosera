import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import {
  buildOmsetKategoriWorkbook,
  canonicalOmsetCategoryBookings,
  courtCategoryAmounts,
  monthDayIndex,
  racketCategoryAmounts,
  STANDARD_RACKET_OVERLAP_CORRECTIONS,
  standardRacketOverlapCorrectionsForMonth,
} from "./omset-kategori-export.ts";
import { labersMonthDayIndex } from "./olsera-labers-export.ts";
import type { AyoPaymentEvent } from "./ayo-payment-events.ts";
import type { BookingDocument } from "./mongodb.ts";

function booking(overrides: Partial<BookingDocument>): BookingDocument {
  return { booking_id: "BOOKING", date: "2026-07-01", field_name: "Court No 1", status: "SUCCESS", total_price: 0, ...overrides } as BookingDocument;
}

function event(identity: string, bookingId: string, amount: number): AyoPaymentEvent {
  return { identity, bookingId, amount } as AyoPaymentEvent;
}

test("Export Omset Kategori Juli memakai payment tervalidasi untuk Padel/Pickleball tanpa menggeser tanggal", () => {
  const bookings = [
    booking({ booking_id: "PAD", date: "2026-07-30", field_name: "Court No 4", total_price: 50_000 }),
    booking({ booking_id: "PICKLE", date: "2026-07-31", field_name: "Pickleball Court No 1", total_price: 25_000 }),
  ];
  const canonical = canonicalOmsetCategoryBookings(bookings, [event("pad-dp", "PAD", 150_000), event("pad-settlement", "PAD", 50_000), event("pickle", "PICKLE", 25_000)]);
  const totals = courtCategoryAmounts(canonical, 31);
  assert.equal(canonical.find((row) => row.booking_id === "PAD")?.date, "2026-07-30");
  assert.equal(totals.padel[29], 200_000);
  assert.equal(totals.pickle[30], 25_000);
  assert.equal(totals.padel.reduce((sum, amount) => sum + amount, 0) + totals.pickle.reduce((sum, amount) => sum + amount, 0), 225_000);
});

test("Export Omset Kategori Juni menambahkan empat pembayaran Rp150.000, dan booking tanpa payment event tetap muncul dengan nilai aslinya (koreksi 20 Agustus)", () => {
  const ids = ["JUNE-1", "JUNE-2", "JUNE-3", "JUNE-4"];
  const bookings = [
    booking({ booking_id: "BASE", date: "2026-06-01", total_price: 241_945_499 }),
    ...ids.map((booking_id, index) => booking({ booking_id, date: `2026-06-${String(index + 4).padStart(2, "0")}`, total_price: index < 2 ? 125_000 : 50_000 })),
    booking({ booking_id: "NO-PAYMENT", date: "2026-06-10", total_price: 999_999 }),
  ];
  const events = [
    event("base", "BASE", 241_945_499),
    ...ids.flatMap((bookingId, index) => [event(`${bookingId}-dp`, bookingId, 150_000), event(`${bookingId}-settlement`, bookingId, index < 2 ? 125_000 : 50_000)]),
    event("JUNE-1-dp", "JUNE-1", 150_000),
  ];
  const canonical = canonicalOmsetCategoryBookings(bookings, events);
  // NO-PAYMENT tidak dihapus: tidak ada payment event untuknya, jadi nilai asli (999_999) dipertahankan apa adanya.
  const noPayment = canonical.find((row) => row.booking_id === "NO-PAYMENT");
  assert.ok(noPayment, "booking tanpa payment event tidak boleh di-drop dari export");
  assert.equal(noPayment.total_price, 999_999);
  const canonicalized = canonical.filter((row) => row.booking_id !== "NO-PAYMENT");
  assert.equal(canonicalized.reduce((sum, row) => sum + row.total_price, 0), 242_895_499);
  assert.equal(courtCategoryAmounts(canonicalized, 30).padel.reduce((sum, amount) => sum + amount, 0), 242_895_499);
});

test("tanpa source payment tervalidasi, fallback booking dan kategori lain tidak berubah", () => {
  const bookings = [booking({ booking_id: "FALLBACK", date: "2026-05-15", total_price: 175_000 })];
  assert.equal(canonicalOmsetCategoryBookings(bookings, null), bookings);
  assert.equal(courtCategoryAmounts(bookings, 31).padel[14], 175_000);
});

test("kategori lapangan memisahkan add-on sewa raket dari pendapatan lapangan", () => {
  const bookings = [booking({ total_price: 200_000, racket_addon_amount: 50_000 })];
  assert.equal(courtCategoryAmounts(bookings, 31).padel[0], 150_000);
});

test("kategori sewa raket mengurangi baris Standard Olsera yang overlap dan menambah add-on AYO ke Premium", () => {
  const result = racketCategoryAmounts(
    [
      { date: "2026-09-30", itemName: "SEWA RAKET - RAKET STANDAR", amount: 30_000 },
      { date: "2026-09-30", itemName: "SEWA RAKET - RAKET PREMIUM", amount: 100_000 },
      { date: "2026-09-27", itemName: "SEWA RAKET - RAKET STANDAR", amount: 30_000 },
      { date: "2026-09-27", itemName: "SEWA RAKET - RAKET STANDAR", amount: 30_000 },
      { date: "2026-09-29", itemName: "SEWA RAKET - RAKET STANDAR", amount: 30_000 },
    ],
    new Map([
      ["2026-09-30", 50_000],
      ["2026-09-27", 100_000],
    ]),
    30,
    new Map([["2026-09-27", 30_000]]),
  );

  assert.equal(result.standard[28], 30_000);
  assert.equal(result.standard[29], 30_000);
  assert.equal(result.premium[26], 100_000);
  assert.equal(result.premium[29], 150_000);
  assert.equal(result.standard[26], 30_000);
});

test("regresi Ribka Nov 2026: koreksi overlap 2026-09-27 tidak boleh mengurangi Raket Standar tgl 27 bulan lain (2026-10/2026-11/2026-12/2027-09)", () => {
  for (const [month, dayCount] of [["2026-10", 31], ["2026-11", 30], ["2026-12", 31], ["2027-09", 30]] as const) {
    assert.equal(standardRacketOverlapCorrectionsForMonth(month).size, 0, `Koreksi 2026-09 tidak boleh muncul di ${month}`);

    // Sekalipun map global STANDARD_RACKET_OVERLAP_CORRECTIONS dipassing langsung
    // (baik dengan maupun tanpa argumen `month`), tgl 27 bulan lain tetap Rp180.000.
    const withoutMonthArg = racketCategoryAmounts(
      [{ date: `${month}-27`, itemName: "SEWA RAKET - RAKET STANDAR", amount: 180_000 }],
      new Map(),
      dayCount,
      STANDARD_RACKET_OVERLAP_CORRECTIONS,
    );
    assert.equal(
      withoutMonthArg.standard[26],
      180_000,
      `Bulan ${month} tgl 27 (tanpa argumen month) harus tetap Rp180.000, bukan Rp150.000`,
    );

    const withMonthArg = racketCategoryAmounts(
      [{ date: `${month}-27`, itemName: "SEWA RAKET - RAKET STANDAR", amount: 180_000 }],
      new Map(),
      dayCount,
      STANDARD_RACKET_OVERLAP_CORRECTIONS,
      month,
    );
    assert.equal(
      withMonthArg.standard[26],
      180_000,
      `Bulan ${month} tgl 27 (dengan argumen month) harus tetap Rp180.000, bukan Rp150.000`,
    );
  }
});

test("koreksi overlap 2026-09-27 tetap berlaku khusus pada 2026-09 dan tidak bocor ke tanggal lain", () => {
  const septemberCorrections = standardRacketOverlapCorrectionsForMonth("2026-09");
  assert.equal(septemberCorrections.size, 1);
  assert.equal(septemberCorrections.get("2026-09-27"), 30_000);

  const result = racketCategoryAmounts(
    [
      { date: "2026-09-27", itemName: "SEWA RAKET - RAKET STANDAR", amount: 180_000 },
      { date: "2026-09-28", itemName: "SEWA RAKET - RAKET STANDAR", amount: 180_000 },
    ],
    new Map(),
    30,
    septemberCorrections,
    "2026-09",
  );
  assert.equal(result.standard[26], 150_000);
  assert.equal(result.standard[27], 180_000);
});

test("racketCategoryAmounts dan courtCategoryAmounts menolak data lintas bulan dan tanggal cacat saat month diberikan", () => {
  const racket = racketCategoryAmounts(
    [
      { date: "2026-11-27", itemName: "SEWA RAKET - RAKET STANDAR", amount: 180_000 },
      { date: "2026-10-27", itemName: "SEWA RAKET - RAKET STANDAR", amount: 90_000 },
      { date: "2026-11-2", itemName: "SEWA RAKET - RAKET STANDAR", amount: 60_000 },
      { date: "2026-11-31", itemName: "SEWA RAKET - RAKET PREMIUM", amount: 100_000 },
      { date: "", itemName: "SEWA RAKET - RAKET PREMIUM", amount: 50_000 },
    ],
    new Map([
      ["2026-11-27", 50_000],
      ["2026-10-27", 75_000],
      ["invalid", 25_000],
    ]),
    30,
    STANDARD_RACKET_OVERLAP_CORRECTIONS,
    "2026-11",
  );
  assert.equal(racket.standard[26], 180_000);
  assert.equal(racket.standard.reduce((sum, value) => sum + value, 0), 180_000);
  assert.equal(racket.premium[26], 50_000);
  assert.equal(racket.premium.reduce((sum, value) => sum + value, 0), 50_000);

  const courts = courtCategoryAmounts(
    [
      booking({ booking_id: "NOV", date: "2026-11-27", field_name: "Court No 1", total_price: 200_000 }),
      booking({ booking_id: "OCT", date: "2026-10-27", field_name: "Court No 1", total_price: 300_000 }),
      booking({ booking_id: "BAD", date: "2026-11-31", field_name: "Pickleball Court No 1", total_price: 100_000 }),
    ],
    30,
    "2026-11",
  );
  assert.equal(courts.padel[26], 200_000);
  assert.equal(courts.padel.reduce((sum, value) => sum + value, 0), 200_000);
  assert.equal(courts.pickle.reduce((sum, value) => sum + value, 0), 0);
});

test("monthDayIndex dan labersMonthDayIndex menolak tanggal di luar bulan dan format tidak valid", () => {
  assert.equal(monthDayIndex("2026-11-27", 30, "2026-11"), 26);
  assert.equal(monthDayIndex("2026-09-27", 30, "2026-11"), -1);
  assert.equal(monthDayIndex("2026-11-31", 30, "2026-11"), -1);
  assert.equal(monthDayIndex("2026-11-00", 30, "2026-11"), -1);
  assert.equal(monthDayIndex("2026-11-2", 30, "2026-11"), -1);
  assert.equal(monthDayIndex("", 30, "2026-11"), -1);

  assert.equal(labersMonthDayIndex("2026-11-27", "2026-11", 30), 26);
  assert.equal(labersMonthDayIndex("2026-09-27", "2026-11", 30), -1);
  assert.equal(labersMonthDayIndex("2026-11-31", "2026-11", 30), -1);
  assert.equal(labersMonthDayIndex("2026-11-2", "2026-11", 30), -1);
});

test("buildOmsetKategoriWorkbook November 2026 menulis Rp180.000 utuh pada Raket Standar tgl 27 dan TOTAL baris cocok", async () => {
  const racket = racketCategoryAmounts(
    [
      { date: "2026-11-01", itemName: "SEWA RAKET - RAKET STANDAR", amount: 4_860_000 },
      { date: "2026-11-27", itemName: "SEWA RAKET - RAKET STANDAR", amount: 180_000 },
    ],
    new Map(),
    30,
    standardRacketOverlapCorrectionsForMonth("2026-11"),
    "2026-11",
  );
  const bytes = await buildOmsetKategoriWorkbook({
    month: "2026-11",
    empty: false,
    rows: [
      {
        kind: "group",
        no: 4,
        label: "Sewa Raket",
        children: [
          { label: "a. Raket Standar", amounts: racket.standard },
          { label: "b. Raket Premium", amounts: racket.premium },
        ],
      },
    ],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0];
  assert.equal(ws.getCell("A2").value, "November'26");
  // Baris 6 = "Sewa Raket", baris 7 = "a. Raket Standar", kolom C (3) = tgl 1 -> tgl 27 = kolom 29 (AC), TOTAL = kolom 33 (AG).
  assert.equal(ws.getCell(7, 2).value, "a. Raket Standar");
  assert.equal(ws.getCell(7, 29).value, 180_000);
  assert.deepEqual(ws.getCell(7, 33).value, { formula: "SUM(C7:AF7)", result: 5_040_000 });
});
