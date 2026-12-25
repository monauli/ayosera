import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  detectReportPeriod,
  extractEmbeddedJpegPages,
  getCashflowCropScale,
  parseFinancialAmount,
  parseFinancialReport,
  normalizeOcrAccountCode,
  stripLetterhead,
  type MappingLine,
  type MappingToken,
} from "./mapping-parser.ts";

test("cashflow crop tidak memperbesar gambar yang sudah diperbesar", () => {
  assert.equal(getCashflowCropScale(true), 1);
  assert.equal(getCashflowCropScale(false), 3);
});

test("kode akun OCR yang salah baca tetap dipulihkan", () => {
  assert.equal(normalizeOcrAccountCode("6Q002"), "60002");
  assert.equal(normalizeOcrAccountCode("60002"), "60002");
  assert.equal(normalizeOcrAccountCode("Biaya"), null);
});

test("nomor rekening panjang tidak dibaca sebagai nominal", () => {
  const row = (y: number, label: string, amount?: string): MappingToken[] => [
    ...label.split(" ").map((text, index) => ({ text, x: index * 10, y, page: 1 })),
    ...(amount ? [{ text: amount, x: 300, y, page: 1 }] : []),
  ];
  const result = parseFinancialReport([
    ...row(0, "Neraca"),
    ...row(10, "Aset Lancar"),
    ...row(20, "11109 OCBC 90800036395", "1,000,000.00"),
    ...row(30, "SubTotal Aset Lancar", "1,000,000.00"),
    ...row(40, "Total Aset", "1,000,000.00"),
    ...row(50, "Kewajiban"),
    ...row(60, "Total Kewajiban", "0.00"),
    ...row(70, "Modal"),
    ...row(80, "31000 Modal", "0.00"),
    ...row(90, "Total Modal", "0.00"),
    ...row(100, "Total Kewajiban dan Modal", "1,000,000.00"),
  ], { rowTolerance: 5, kind: "balance-sheet" });
  assert.equal(result.status, "ok");
  if (result.status === "ok") assertAmount(findLine(result.lines, "11109").value, 1_000_000, "11109 OCBC");
});

test("angka modal dengan satu digit OCR ekstra dikoreksi dari Total Modal", () => {
  const row = (y: number, label: string, amount?: string): MappingToken[] => [
    ...label.split(" ").map((text, index) => ({ text, x: index * 10, y, page: 1 })),
    ...(amount ? [{ text: amount, x: 300, y, page: 1 }] : []),
  ];
  const result = parseFinancialReport([
    ...row(0, "Neraca"), ...row(10, "Aset Lancar"),
    ...row(20, "11105 Bank", "300.00"), ...row(30, "SubTotal Aset Lancar", "300.00"),
    ...row(40, "Total Aset", "300.00"), ...row(50, "Kewajiban"),
    ...row(60, "Total Kewajiban", "0.00"), ...row(70, "Modal"),
    ...row(80, "31000 Modal", "100.00"), ...row(90, "33000 Laba rugi ditahan", "200.00"),
    ...row(100, "Pendapatan Periode ini", "1,000,000,000.00"), ...row(110, "Total Modal", "300.00"),
    ...row(120, "Total Kewajiban dan Modal", "300.00"),
  ], { rowTolerance: 5, kind: "balance-sheet" });
  assert.equal(result.status, "ok");
  if (result.status === "ok") assertAmount(findLabel(result.lines, /^Pendapatan Periode ini$/i).value, 0, "Pendapatan Periode ini");
});

type Fixture = { source: string; rowTolerance: number; tokens: MappingToken[] };

function loadFixture(name: string): Fixture {
  return JSON.parse(readFileSync(new URL(`./__fixtures__/${name}.json`, import.meta.url), "utf8")) as Fixture;
}

/** Nominal dibandingkan dengan epsilon kecil — nilai desimal ikut dijumlah float. */
function assertAmount(actual: number | null | undefined, expected: number, message: string): void {
  assert.ok(actual !== null && actual !== undefined, `${message}: nilai tidak ada`);
  assert.ok(Math.abs(actual - expected) < 0.005, `${message}: dapat ${actual}, seharusnya ${expected}`);
}

function findLine(lines: readonly MappingLine[], code: string): MappingLine {
  const line = lines.find((l) => l.code === code);
  assert.ok(line, `baris dengan kode akun ${code} tidak ditemukan`);
  return line;
}

function findLabel(lines: readonly MappingLine[], pattern: RegExp): MappingLine {
  const line = lines.find((l) => pattern.test(l.label));
  assert.ok(line, `baris dengan label ${pattern} tidak ditemukan`);
  return line;
}

test("PDF scan dengan satu JPEG full-page mengembalikan gambar asli per halaman", async (t) => {
  const fixturePath = "tmp/fixtures/keuangan/keuangan/Laporan Keuangan 0226.pdf";
  if (!existsSync(fixturePath)) {
    t.skip("Fixture PDF lokal di tmp/ tidak ikut di-commit ke repositori publik");
    return;
  }
  const bytes = new Uint8Array(readFileSync(fixturePath));
  const images = await extractEmbeddedJpegPages(bytes);

  assert.deepEqual(
    images.map((image) => image && [image.width, image.height]),
    [
      [2480, 3507],
      [2480, 3507],
      [2480, 3507],
    ],
  );
  assert.ok(images.every((image) => image !== null && image.data.length > 1_000_000));
});

test("PDF scan compressed dengan Flate lalu JPEG juga mengembalikan gambar asli", async (t) => {
  const fixturePath = "tmp/fixtures/keuangan/Laporan Keuangan 0226_compressed.pdf";
  if (!existsSync(fixturePath)) {
    t.skip("Fixture PDF lokal di tmp/ tidak ikut di-commit ke repositori publik");
    return;
  }
  const bytes = new Uint8Array(readFileSync(fixturePath));
  const images = await extractEmbeddedJpegPages(bytes);

  assert.deepEqual(
    images.map((image) => image && [image.width, image.height]),
    [
      [1240, 1754],
      [1240, 1754],
      [1240, 1754],
    ],
  );
  assert.ok(images.every((image) => image !== null && image.data[0] === 0xff && image.data[1] === 0xd8));
});

describe("parseFinancialAmount", () => {
  test("format Indonesia (titik ribuan, koma desimal)", () => {
    assert.equal(parseFinancialAmount("33.230.000,00"), 33230000);
    assert.equal(parseFinancialAmount("20.614.923,86"), 20614923.86);
    assert.equal(parseFinancialAmount("0,00"), 0);
  });

  test("format US (koma ribuan, titik desimal) — dipakai fixture scan Feb-2026", () => {
    assert.equal(parseFinancialAmount("39,981,000.00"), 39981000);
    assert.equal(parseFinancialAmount("40,053.48"), 40053.48);
  });

  test("tanpa desimal: pemisah terakhir diikuti 3 digit = ribuan, bukan desimal", () => {
    assert.equal(parseFinancialAmount("8,336,399"), 8336399);
    assert.equal(parseFinancialAmount("2,600"), 2600);
    assert.equal(parseFinancialAmount("560,679"), 560679);
  });

  test("negatif: kurung akuntansi dan minus menempel", () => {
    assert.equal(parseFinancialAmount("(162.000,00)"), -162000);
    assert.equal(parseFinancialAmount("-1.244.490,25"), -1244490.25);
  });

  test("bukan nominal", () => {
    // Tanda hubung telanjang ditangani terpisah sebagai placeholder nihil /
    // tanda negatif, jadi di sini harus null — bukan 0.
    assert.equal(parseFinancialAmount("-"), null);
    assert.equal(parseFinancialAmount("V"), null);
    assert.equal(parseFinancialAmount("Penjualan"), null);
    assert.equal(parseFinancialAmount(""), null);
  });
});

describe("parseFinancialReport — fixture Feb-2026 (PDF hasil scan, OCR)", () => {
  const fixture = loadFixture("mapping-laba-rugi-feb-2026-scan");
  const result = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance });

  test("diterima, dan offset layout terdeteksi otomatis sebagai 1 baris", () => {
    assert.equal(result.status, "ok");
    assert.ok(result.status === "ok");
    // Dokumen ini mencetak nominal 1 baris DI ATAS labelnya. Offset tidak
    // di-hardcode: asosiasi lurus dicoba dulu dan ditolak karena totalnya
    // tidak rekonsiliasi.
    assert.equal(result.rowOffsetApplied, 1);
  });

  test("baris pendapatan sesuai angka terverifikasi", () => {
    assert.ok(result.status === "ok");
    assertAmount(findLine(result.lines, "40000").value, 39981000, "40000 Penjualan");
    assertAmount(findLine(result.lines, "40001").value, 98453500, "40001 Pendapatan Court Fees");
    assertAmount(findLine(result.lines, "40002").value, 15033000, "40002 Penjualan produk LABERS");
    assertAmount(findLine(result.lines, "40005").value, 40000, "40005 Pendapatan Hairwash dan Manicure");
    assertAmount(findLine(result.lines, "46100").value, -584600, "46100 Potongan penjualan");
    assertAmount(findLine(result.lines, "46300").value, -60000, "46300 Return penjualan");
    assertAmount(findLabel(result.lines, /^Total Pendapatan$/i).value, 152862900, "Total Pendapatan");
  });

  test("placeholder nihil jadi 0 dan ditandai, bukan barisnya hilang", () => {
    assert.ok(result.status === "ok");
    // Baris 40004 di dokumen berisi tanda "–". OCR membacanya sebagai ":"
    // dengan confidence 0, jadi tidak ada nominal sama sekali di sel itu.
    const pickleball = findLine(result.lines, "40004");
    assert.equal(pickleball.value, 0);
    assert.equal(pickleball.assumedZero, true);
    assert.match(pickleball.label, /Pickleball/);
  });

  test("tanda minus yang berdiri sendiri terbaca sebagai tanda negatif", () => {
    assert.ok(result.status === "ok");
    // Pada fixture ini minus adalah token terpisah ~175px di kiri angkanya.
    assertAmount(findLine(result.lines, "50500").value, -142000, "50500 Potongan pembelian");
    assertAmount(findLine(result.lines, "70001").value, -2600, "70001 Pembulatan");
  });

  test("subtotal dan baris turunan sesuai angka terverifikasi", () => {
    assert.ok(result.status === "ok");
    assertAmount(findLabel(result.lines, /^Total Biaya Pokok Penjualan$/i).value, 32428163.86, "Total BPP");
    assertAmount(findLabel(result.lines, /Laba Kotor/i).value, 120434736.14, "Laba Kotor");
    assertAmount(findLabel(result.lines, /^Total Biaya Operasional$/i).value, 122584699, "Total Biaya Operasional");
    assertAmount(findLabel(result.lines, /^Laba Bersih$/i).value, -2670588.83, "Laba Bersih");
  });

  test("baris biaya operasional lengkap dan berlabel benar", () => {
    assert.ok(result.status === "ok");
    assertAmount(findLine(result.lines, "60001").value, 8000000, "60001 Biaya keamanan - Security");
    assertAmount(findLine(result.lines, "60002").value, 35000000, "60002 Biaya Sewa");
    assertAmount(findLine(result.lines, "60003").value, 31500000, "60003 Amortisasi By Pra Operasional");
    assertAmount(findLine(result.lines, "60100").value, 22689000, "60100 Biaya gaji");
    assertAmount(findLine(result.lines, "60200").value, 17059300, "60200 Biaya air listrik telephone");
    assertAmount(findLine(result.lines, "60300").value, 8336399, "60300 Biaya perlengkapan");
  });

  test("halaman Neraca dan Arus Kas di bundel yang sama tidak ikut terparse", () => {
    assert.ok(result.status === "ok");
    // Berkas ini 3 halaman: Laba Rugi, Neraca, Arus Kas. Parsing berhenti di
    // baris Laba Bersih supaya kode akun Neraca tidak ikut direkonsiliasi.
    assert.equal(result.lines.at(-1)?.label.trim(), "Laba Bersih");
    assert.equal(result.lines.some((l) => l.code?.startsWith("111")), false);
  });

  test("seluruh cek rekonsiliasi lulus", () => {
    assert.ok(result.status === "ok");
    assert.equal(result.checks.every((c) => c.passed), true);
    assert.equal(result.checks.filter((c) => c.kind === "section").length, 5);
  });

  test("periode terbaca dari kop surat: Feb-26", () => {
    assert.ok(result.status === "ok");
    assert.equal(result.period, "2026-02");
  });

  test("kop surat tidak ikut jadi baris data, dan isi laporan utuh", () => {
    assert.ok(result.status === "ok");
    // Nama perusahaan, judul laporan, dan baris periode terbaca OCR sebagai
    // baris tersendiri ("Li I= BC PADEL CLUB", "La Laporan Laba Rugi", "Ea",
    // "Feb-26"). Semuanya kop, bukan data.
    for (const junk of [/BC PADEL CLUB/i, /Laporan Laba Rugi/i, /^Feb-?26$/i, /^Ea$/]) {
      assert.equal(result.lines.some((l) => junk.test(l.label)), false, `kop ${junk} masih ikut terbaca`);
    }
    // Judul section tepat di atas akun pertama BUKAN kop dan harus bertahan.
    assert.equal(result.lines[0]?.label, "Pendapatan");
    // Pembersihan tidak boleh mengurangi isi: angka acuan Februari 2026.
    assert.equal(result.lines.filter((l) => l.kind === "detail").length, 19);
    assert.equal(result.checks.length, 6);
    assert.equal(result.checks.every((c) => c.passed), true);
  });
});

describe("parseFinancialReport — fixture Mei-2026 (PDF digital, text layer)", () => {
  const fixture = loadFixture("mapping-laba-rugi-mei-2026-digital");
  const result = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance });

  test("diterima tanpa offset — dokumen ini nominalnya sebaris dengan label", () => {
    assert.equal(result.status, "ok");
    assert.ok(result.status === "ok");
    assert.equal(result.rowOffsetApplied, 0);
  });

  test("format angka Indonesia dan negatif berkurung terbaca", () => {
    assert.ok(result.status === "ok");
    assertAmount(findLine(result.lines, "40000").value, 33230000, "40000 Penjualan");
    assertAmount(findLine(result.lines, "40001").value, 258357500, "40001 Pendapatan Court Fees");
    // Tercetak "(162.000,00)" — notasi kurung, bukan minus.
    assertAmount(findLine(result.lines, "50500").value, -162000, "50500 Potongan pembelian");
    assertAmount(findLine(result.lines, "51000").value, 17685139.51, "51000 Harga pokok penjualan");
  });

  test("nilai nihil tercetak 0,00 terbaca 0 tanpa ditandai asumsi", () => {
    assert.ok(result.status === "ok");
    const pickleball = findLine(result.lines, "40004");
    assert.equal(pickleball.value, 0);
    assert.equal(pickleball.assumedZero, false);
  });

  test("periode terbaca dari kop surat: Mei 2026", () => {
    assert.ok(result.status === "ok");
    assert.equal(result.period, "2026-05");
  });

  test("laporan lintas halaman tersambung dan seluruh cek lulus", () => {
    assert.ok(result.status === "ok");
    // Section Biaya Operasional terpotong batas halaman 1/2.
    assertAmount(findLine(result.lines, "60005").value, 15071000, "60005 (halaman 1)");
    assertAmount(findLine(result.lines, "60701").value, 4245600, "60701 (halaman 2)");
    assertAmount(findLabel(result.lines, /^Total Biaya Operasional$/i).value, 178852843, "Total Biaya Operasional");
    assertAmount(findLabel(result.lines, /^Laba bersih$/i).value, 129448027.24, "Laba bersih");
    assert.equal(result.checks.every((c) => c.passed), true);
  });

  test("memulihkan angka pendapatan non-operasional saat OCR salah membaca digit", () => {
    let incomeSeen = false;
    let subtotalSeen = false;
    const corrupted = fixture.tokens.map((token) => {
      if (token.text === "77.522,77" && !incomeSeen) {
        incomeSeen = true;
        return { ...token, text: "711.522,77" };
      }
      if (token.text === "77.522,77" && !subtotalSeen) {
        subtotalSeen = true;
        return { ...token, text: "71.522,77" };
      }
      return token;
    });
    const repaired = parseFinancialReport(corrupted, { rowTolerance: fixture.rowTolerance });
    assert.equal(repaired.status, "ok");
    assert.ok(repaired.status === "ok");
    assertAmount(findLine(repaired.lines, "70000").value, 77522.77, "70000 Pendapatan lain lain");
    assertAmount(findLabel(repaired.lines, /^Total Pendapatan non operasional$/i).value, 77522.77, "Subtotal pendapatan non-operasional");
  });

  test("memulihkan tanda biaya yang hilang dari OCR", () => {
    const corrupted = fixture.tokens.map((token) => token.text === "(162.000,00)" ? { ...token, text: "162.000,00" } : token);
    const repaired = parseFinancialReport(corrupted, { rowTolerance: fixture.rowTolerance });
    assert.equal(repaired.status, "ok");
    assert.ok(repaired.status === "ok");
    assertAmount(findLine(repaired.lines, "50500").value, -162000, "50500 Potongan pembelian");
  });
});

describe("Neraca — fixture Feb-2026 halaman 2 (PDF hasil scan, OCR)", () => {
  const fixture = loadFixture("mapping-laba-rugi-feb-2026-scan");
  const result = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance, kind: "balance-sheet" });

  test("diterima, dengan offset layoutnya SENDIRI", () => {
    assert.ok(result.status === "ok", result.status === "rejected" ? result.reason : "");
    // Berkas yang SAMA: Laba Rugi di halaman 1 mencetak nominal satu baris di
    // atas labelnya (offset 1), Neraca di halaman 2 sebaris (offset 0). Tiap
    // laporan mendeteksi offsetnya sendiri, bukan mewarisi milik tetangganya.
    assert.equal(result.rowOffsetApplied, 0);
    assert.equal(result.period, "2026-02");
  });

  test("angka terverifikasi Februari 2026", () => {
    assert.ok(result.status === "ok");
    assertAmount(findLabel(result.lines, /^Total Aset$/i).value, 2116925420.78, "Total Aset");
    assertAmount(findLabel(result.lines, /^Total Kewajiban$/i).value, 120217139, "Total Kewajiban");
    assertAmount(findLabel(result.lines, /^Total Modal$/i).value, 1996708281.78, "Total Modal");
    assertAmount(findLabel(result.lines, /^Total Kewajiban dan Modal$/i).value, 2116925420.78, "Total Kewajiban dan Modal");
  });

  test("nominal yang terdorong ke dalam label oleh derau OCR tetap terbaca", () => {
    assert.ok(result.status === "ok");
    // Baris ini terbaca OCR sebagai "11702 Biaya Pra Operasional
    // 1,572,107,617.00 beluw Tut Ponloayor" — nominalnya di tengah, derau di
    // kanannya. Ini nominal TERBESAR di laporan; kalau hilang, Neraca ditolak.
    const line = findLine(result.lines, "11702");
    assertAmount(line.value, 1572107617, "11702 Biaya Pra Operasional");
    assert.equal(line.label, "Biaya Pra Operasional");
  });

  test("baris tanpa kode akun tetap terhitung sebagai detail bila section-nya ditutup subtotal", () => {
    assert.ok(result.status === "ok");
    // "Pendapatan Periode ini" dicetak TANPA kode akun. Kalau ia dianggap
    // baris turunan, Total Modal meleset persis sebesar nilainya.
    const line = findLabel(result.lines, /^Pendapatan Periode ini$/i);
    assert.equal(line.kind, "detail");
    assertAmount(line.value, -2680094.81, "Pendapatan Periode ini");
  });

  test("token simbol di kiri label dibuang supaya baris penutup tetap dikenali", () => {
    assert.ok(result.status === "ok");
    // OCR membaca baris ini sebagai "/™ Total Aset Lancar". Dengan awalan itu
    // ia bukan subtotal, dan section Aset tidak pernah tertutup.
    assert.equal(findLabel(result.lines, /^Total Aset Lancar$/i).kind, "subtotal");
  });

  test("token OCR pendek di depan Total tidak menggandakan section Modal", () => {
    const index = fixture.tokens.findIndex((token, i, tokens) => token.page === 2 && token.text === "Total" && tokens[i + 1]?.text === "Modal");
    assert.notEqual(index, -1);
    const total = fixture.tokens[index];
    const tokens = [...fixture.tokens.slice(0, index), { ...total, text: "fs", x: total.x - 80 }, ...fixture.tokens.slice(index)];
    const parsed = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "balance-sheet" });

    assert.ok(parsed.status === "ok", parsed.status === "rejected" ? parsed.reason : "");
    assert.equal(findLabel(parsed.lines, /^Total Modal$/i).kind, "subtotal");
  });

  test("identitas Neraca diperiksa, dan halaman tetangga tidak ikut terbawa", () => {
    assert.ok(result.status === "ok");
    assert.equal(result.checks.every((c) => c.passed), true);
    assert.ok(result.checks.some((c) => c.kind === "final" && /Total Aset = Total Kewajiban dan Modal/.test(c.label)));
    // Laba Rugi (halaman 1) dan Arus Kas (halaman 3) tidak boleh ikut.
    assert.equal(result.lines.some((l) => l.code?.startsWith("40")), false);
    assert.equal(result.lines.some((l) => /^Saldo Kas/i.test(l.label)), false);
  });
});

describe("Arus Kas — fixture Feb-2026 halaman 3 (PDF hasil scan, OCR)", () => {
  const fixture = loadFixture("mapping-laba-rugi-feb-2026-scan");
  const result = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance, kind: "cashflow" });

  test("diterima walau TIDAK ADA kode akun sama sekali", () => {
    assert.ok(result.status === "ok", result.status === "rejected" ? result.reason : "");
    assert.equal(result.period, "2026-02");
    // Laporan ini tidak mencetak kode akun, jadi "detail = punya kode akun"
    // tidak berlaku di sini. Keenam baris aktivitas tetap harus jadi detail.
    assert.equal(result.lines.filter((l) => l.kind === "detail").length, 6);
    assert.equal(result.lines.every((l) => l.code === null), true);
  });

  test("subtotal dengan noise OCR sebelum SubTotal tetap menutup section", () => {
    const tokens = fixture.tokens.map((token) => token.page === 3 && token.text === "Total" ? { ...token, text: "~<ubTotal" } : token);
    const parsed = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "cashflow" });
    assert.ok(parsed.status === "ok", parsed.status === "rejected" ? parsed.reason : "");
  });

  test("angka terverifikasi Februari 2026", () => {
    assert.ok(result.status === "ok");
    assertAmount(findLabel(result.lines, /^Total Aktivitas Operasional$/i).value, -147870178.97, "Total Aktivitas Operasional");
    assertAmount(findLabel(result.lines, /^Saldo Kas Awal$/i).value, 448625339.61, "Saldo Kas Awal");
    assertAmount(findLabel(result.lines, /^Saldo Kas Akhir$/i).value, 300755160.64, "Saldo Kas Akhir");
  });

  test("baris turunan di bawah subtotal TIDAK ikut jadi detail", () => {
    assert.ok(result.status === "ok");
    // Ketiganya bernilai dan tanpa kode akun, sama seperti baris aktivitas di
    // atasnya. Yang membedakan: tidak ada baris "Total ..." sesudahnya.
    for (const pattern of [/Penurunan Kas$/i, /^Saldo Kas Awal$/i, /^Saldo Kas Akhir$/i]) {
      assert.equal(findLabel(result.lines, pattern).kind, "derived", `${pattern} seharusnya baris turunan`);
    }
  });

  test("identitas Arus Kas diperiksa: saldo awal + aktivitas = saldo akhir", () => {
    assert.ok(result.status === "ok");
    assert.equal(result.checks.every((c) => c.passed), true);
    const final = result.checks.find((c) => c.kind === "final");
    assert.ok(final);
    assert.match(final.label, /Saldo Kas Awal \+ aktivitas = Saldo Kas Akhir/);
    assertAmount(final.actual, 300755160.64, "saldo awal + aktivitas");
  });

  test("token OCR pendek di depan Saldo Kas Akhir tidak membuat Arus Kas hilang", () => {
    const index = fixture.tokens.findIndex((token, i, tokens) => token.page === 3 && token.text === "Saldo" && tokens[i + 1]?.text === "Kas");
    assert.notEqual(index, -1);
    const saldo = fixture.tokens[index];
    const tokens = [...fixture.tokens.slice(0, index), { ...saldo, text: "fs", x: saldo.x - 80 }, ...fixture.tokens.slice(index)];
    const parsed = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "cashflow" });

    assert.ok(parsed.status === "ok", parsed.status === "rejected" ? parsed.reason : "");
    assert.equal(findLabel(parsed.lines, /^Saldo Kas Akhir$/i).value, 300755160.64);
  });

  test("typo ringan pada Saldo Kas Akhir tetap dikenali sebagai penanda laporan", () => {
    const tokens = fixture.tokens.map((token) => (token.page === 3 && token.text === "Saldo" ? { ...token, text: "Saido" } : token));
    const parsed = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "cashflow" });

    assert.ok(parsed.status === "ok", parsed.status === "rejected" ? parsed.reason : "");
    assert.equal(findLabel(parsed.lines, /^Saido Kas Akhir$/i).value, 300755160.64);
  });
});

describe("diagnosa penolakan menunjuk baris, bukan cuma selisih", () => {
  const fixture = loadFixture("mapping-laba-rugi-feb-2026-scan");

  /**
   * Reproduksi persis kegagalan production: satu token "Total" pada baris
   * "Total Modal" terbaca "Totai". Baris itu lalu lolos TOTAL_PREFIX, dihitung
   * sebagai baris detail, dan section Modal terjumlah DUA KALI —
   * 2 x 1.996.708.281,78 = 3.993.416.563,56, angka yang benar-benar muncul di
   * layar pengguna.
   */
  const index = fixture.tokens.findIndex((t, i) => t.page === 2 && t.text === "Total" && fixture.tokens[i + 1]?.text === "Modal");
  const tokens = fixture.tokens.map((token, i) => (i === index ? { ...token, text: "Totai" } : token));
  const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "balance-sheet" });

  test("yang dilaporkan adalah percobaan TERBAIK, bukan yang terakhir dicoba", () => {
    assert.ok(result.status === "warning");
    // offset 0 gagal 1 cek, offset 1 gagal 3. Sebelum perbaikan ini yang tampil
    // di layar adalah offset 1 — tiga selisih raksasa yang tidak satu pun
    // menunjuk ke sebab sebenarnya.
    assert.deepEqual(result.attempts.map((a) => [a.rowOffset, a.failedChecks.length]), [[0, 1], [1, 3]]);
    assert.equal(result.bestAttempt?.rowOffset, 0);
    assert.equal(result.bestAttempt?.failedChecks.length, 1);
  });

  test("baris biang keladinya ikut disebut, lengkap dengan nilainya", () => {
    assert.ok(result.status === "warning");
    const check = result.bestAttempt?.failedChecks[0];
    assert.ok(check);
    assert.equal(check.label, "Total Kewajiban dan Modal");
    assertAmount(check.actual, 3993416563.56, "jumlah detail section Modal");
    // Inilah yang dulu tidak ada: nama baris yang membuat jumlahnya dobel.
    const culprit = check.contributors.find((line) => /Totai Modal/.test(line.label));
    assert.ok(culprit, `baris penyebab tidak disebut: ${JSON.stringify(check.contributors)}`);
    assertAmount(culprit.value, 1996708281.78, "Totai Modal");
    assert.match(result.reason, /Totai Modal/);
    assert.match(result.reason, /nominal sebaris dengan label/);
  });

  test("dokumen yang lolos pun membawa daftar baris tiap ceknya", () => {
    for (const kind of ["profit-loss", "balance-sheet", "cashflow"] as const) {
      const ok = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance, kind });
      assert.ok(ok.status === "ok");
      assert.equal(ok.checks.every((c) => c.contributors.length > 0), true, `${kind}: ada cek tanpa daftar baris`);
      // Daftarnya harus benar-benar menjumlah ke `actual`, bukan sekadar hiasan.
      for (const check of ok.checks) {
        const sum = check.contributors.reduce((total, line) => total + line.value, 0);
        assert.ok(Math.abs(sum - check.actual) < 0.005, `${kind} / ${check.label}: ${sum} != ${check.actual}`);
      }
    }
  });
});

describe("laporan yang tidak ada di berkas dibedakan dari yang ditolak", () => {
  const fixture = loadFixture("mapping-laba-rugi-mei-2026-digital");

  test("PDF Laba Rugi saja: Neraca dan Arus Kas ditandai tidak ada, bukan ditolak", () => {
    for (const kind of ["balance-sheet", "cashflow"] as const) {
      const result = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance, kind });
      assert.ok(result.status === "rejected");
      assert.equal(result.notFound, true);
      assert.match(result.reason, /tidak ada di berkas PDF ini/);
    }
  });

  test("Laba Rugi di berkas yang sama tetap terbaca utuh", () => {
    const result = parseFinancialReport(fixture.tokens, { rowTolerance: fixture.rowTolerance, kind: "profit-loss" });
    assert.ok(result.status === "ok");
    assert.equal(result.lines.filter((l) => l.kind === "detail").length, 48);
  });
});

describe("pengaman aritmatika — dokumen yang tidak rekonsiliasi tetap ditampilkan", () => {
  const fixture = loadFixture("mapping-laba-rugi-feb-2026-scan");

  /** Buang token pertama yang cocok, meniru satu kegagalan baca OCR. */
  function withoutToken(match: (token: MappingToken, tokens: MappingToken[]) => boolean): MappingToken[] {
    const tokens = fixture.tokens;
    const index = tokens.findIndex((token) => match(token, tokens));
    assert.notEqual(index, -1, "token yang mau dibuang tidak ditemukan di fixture");
    return tokens.filter((_, i) => i !== index);
  }

  test("tanda minus hilang (sign flip yang benar-benar terjadi di 158 DPI) ditolak", () => {
    // Spike membuktikan pada render 158 DPI tanda minus untuk 142.000 hilang
    // dan terbaca +142.000, tanpa sinyal confidence apa pun. Ini simulasi
    // persis kegagalan itu di atas token 300 DPI yang utuh.
    const anchor = fixture.tokens.find((t) => t.text === "142,000.00");
    assert.ok(anchor, "token 142,000.00 tidak ada di fixture");
    const tokens = withoutToken(
      (t) => t.text === "-" && t.page === anchor.page && t.x < anchor.x && Math.abs(t.y - anchor.y) <= fixture.rowTolerance,
    );
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance });
    assert.equal(result.status, "warning");
    assert.ok(result.status === "warning");
    assert.match(result.reason, /tidak rekonsiliasi/);
    // Selisihnya harus 2x nominalnya — tanda yang terbalik, bukan nilai hilang.
    const failed = result.attempts.find((a) => a.rowOffset === 1)?.failedChecks ?? [];
    assert.ok(failed.some((c) => Math.abs(c.difference - 284000) < 0.005), `selisih tak terduga: ${JSON.stringify(failed)}`);
  });

  test("satu baris detail terlewat ditolak", () => {
    const tokens = withoutToken((t) => t.text === "17,059,300");
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance });
    assert.equal(result.status, "warning");
  });

  test("Neraca yang tidak seimbang tetap ditampilkan sebagai warning", () => {
    // Satu baris aset hilang: Total Aset Lancar tidak lagi sama dengan jumlah
    // detailnya, DAN Total Aset tidak lagi sama dengan Total Kewajiban dan
    // Modal. Neraca yang tidak seimbang tidak boleh pernah lolos.
    const tokens = withoutToken((t) => t.text === "4,250,000.00");
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "balance-sheet" });
    assert.equal(result.status, "warning");
    assert.ok(result.status === "warning");
    assert.match(result.reason, /Neraca tidak rekonsiliasi/);
  });

  test("Arus Kas yang saldo awalnya salah baca tetap ditampilkan sebagai warning", () => {
    // Identitas saldo awal + aktivitas = saldo akhir langsung meleset, walau
    // subtotal aktivitasnya sendiri masih benar — persis kelas kesalahan yang
    // tidak akan tertangkap cek subtotal saja.
    const tokens = fixture.tokens.map((token) => (token.text === "448,625,339.61" ? { ...token, text: "448,625,449.61" } : token));
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "cashflow" });
    assert.equal(result.status, "warning");
    assert.ok(result.status === "warning");
    assert.match(result.reason, /Arus Kas tidak rekonsiliasi/);
  });

  test("Arus Kas yang satu baris aktivitasnya hilang tetap ditampilkan sebagai warning", () => {
    const tokens = withoutToken((t) => t.text === "4,560,000.00");
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance, kind: "cashflow" });
    assert.equal(result.status, "warning");
  });

  test("satu digit salah baca tetap ditampilkan sebagai warning", () => {
    // 98,453,500.00 -> 98,453,600.00: satu digit, mustahil dilihat mata.
    const tokens = fixture.tokens.map((t) => (t.text === "98,453,500.00" ? { ...t, text: "98,453,600.00" } : t));
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance });
    assert.equal(result.status, "warning");
  });

  test("alasan penolakan menyebut kedua offset yang dicoba", () => {
    const tokens = withoutToken((t) => t.text === "17,059,300");
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance });
    assert.ok(result.status === "warning");
    assert.deepEqual(result.attempts.map((a) => a.rowOffset), [0, 1]);
  });

  test("dokumen tanpa baris Laba Bersih ditolak, tidak diterima separuh", () => {
    const tokens = fixture.tokens.filter((t) => !/^(Laba|Bersih)$/.test(t.text));
    const result = parseFinancialReport(tokens, { rowTolerance: fixture.rowTolerance });
    assert.equal(result.status, "rejected");
  });
});

describe("detectReportPeriod — periode dari kop surat", () => {
  test("format kop yang benar-benar dipakai kedua fixture", () => {
    assert.equal(detectReportPeriod(["Feb-26"]), "2026-02");
    assert.equal(detectReportPeriod(["Mei 2026"]), "2026-05");
  });

  test("variasi bulan Indonesia dan Inggris, panjang maupun singkat", () => {
    assert.equal(detectReportPeriod(["Januari 2026"]), "2026-01");
    assert.equal(detectReportPeriod(["Mar-26"]), "2026-03");
    assert.equal(detectReportPeriod(["Agt 2026"]), "2026-08");
    assert.equal(detectReportPeriod(["August 2026"]), "2026-08");
    assert.equal(detectReportPeriod(["Okt/25"]), "2025-10");
    // Ejaan lama yang masih muncul di dokumen Indonesia.
    assert.equal(detectReportPeriod(["Nop-25"]), "2025-11");
    assert.equal(detectReportPeriod(["Des 2026"]), "2026-12");
  });

  test("baris kop lain tidak pernah ditebak jadi periode", () => {
    assert.equal(detectReportPeriod(["Li I= BC PADEL CLUB", "La Laporan Laba Rugi", "Ea"]), null);
    assert.equal(detectReportPeriod(["bi - BC PADEL CLUB"]), null);
    assert.equal(detectReportPeriod([]), null);
  });

  test("tahun di luar 2000-2100 ditolak, bukan dipakai", () => {
    assert.equal(detectReportPeriod(["Jan 1999"]), null);
    assert.equal(detectReportPeriod(["Jan 2101"]), null);
  });

  test("baris pertama yang cocok yang dipakai", () => {
    assert.equal(detectReportPeriod(["BC PADEL CLUB", "Feb-26", "Mar-26"]), "2026-02");
  });
});

describe("stripLetterhead — kop dibuang, data tidak", () => {
  const line = (over: Partial<MappingLine>): MappingLine => ({ code: null, label: "", value: null, kind: "header", page: 1, assumedZero: false, ...over });

  test("baris sebelum akun pertama dibuang, kecuali judul section tepat di atasnya", () => {
    const cleaned = stripLetterhead([
      line({ label: "BC PADEL CLUB", value: 1, kind: "derived" }),
      line({ label: "Feb-26", value: 8, kind: "derived" }),
      line({ label: "Pendapatan" }),
      line({ label: "Penjualan", code: "40000", value: 100, kind: "detail" }),
      line({ label: "Total Pendapatan", value: 100, kind: "subtotal" }),
    ]);
    assert.deepEqual(cleaned.map((l) => l.label), ["Pendapatan", "Penjualan", "Total Pendapatan"]);
  });

  test("serpihan 1-2 karakter dibuang di mana pun, baris data tidak pernah", () => {
    const cleaned = stripLetterhead([
      line({ label: "Pendapatan" }),
      line({ label: "Penjualan", code: "40000", value: 100, kind: "detail" }),
      line({ label: "WO", value: 3, kind: "derived" }),
      line({ label: "Total Pendapatan", value: 100, kind: "subtotal" }),
      line({ label: "Laba Kotor", value: 100, kind: "derived" }),
    ]);
    assert.deepEqual(cleaned.map((l) => l.label), ["Pendapatan", "Penjualan", "Total Pendapatan", "Laba Kotor"]);
  });

  test("dokumen tanpa baris akun dibiarkan apa adanya, bukan dikosongkan", () => {
    const lines = [line({ label: "BC PADEL CLUB" }), line({ label: "Laporan Laba Rugi" })];
    assert.equal(stripLetterhead(lines).length, 2);
  });
});
