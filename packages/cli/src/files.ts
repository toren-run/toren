/**
 * Upload-time file parsing: bytes in, pages of plain text out. Parsing happens
 * exactly once here; agents consume the pages through the read_attachment builtin,
 * so a resumed run replays recorded reads and never re-parses.
 */

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const PAGE_CHARS = 4_000;

const TEXT_TYPES: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  yaml: "text/yaml", yml: "text/yaml", html: "text/html", xml: "text/xml", log: "text/plain",
};

/** Providers cap a single image around 5 MB; larger photos are refused at upload, not at model-call time. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

/** Image media type from magic bytes (preferred) or the extension; null if not an image. */
export function sniffImage(name: string, data: Buffer): string | null {
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 4).toString("hex") === "89504e47") return "image/png";
  if (data.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return IMAGE_EXT[(name.split(".").at(-1) ?? "").toLowerCase()] ?? null;
}

export function paginate(text: string): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (clean.length === 0) return [""];
  const pages: string[] = [];
  for (let i = 0; i < clean.length; i += PAGE_CHARS) pages.push(clean.slice(i, i + PAGE_CHARS));
  return pages;
}

export async function parseFile(name: string, data: Buffer): Promise<{ mediaType: string; pages: string[] }> {
  if (data.length > MAX_FILE_BYTES) throw new Error(`file too large (${data.length} bytes; max ${MAX_FILE_BYTES})`);
  const ext = (name.split(".").at(-1) ?? "").toLowerCase();

  // Images carry no text pages: the loop puts them into the user turn itself.
  const image = sniffImage(name, data);
  if (image) {
    if (data.length > MAX_IMAGE_BYTES) throw new Error(`image too large (${(data.length / 1048576).toFixed(1)} MB; max 5 MB)`);
    return { mediaType: image, pages: [] };
  }

  if (ext === "pdf" || data.subarray(0, 5).toString("latin1") === "%PDF-") {
    const { default: pdfParse } = await import("pdf-parse");
    const parsed = await pdfParse(data);
    return { mediaType: "application/pdf", pages: paginate(parsed.text) };
  }

  if (ext === "docx") {
    const mammoth = await import("mammoth");
    const out = await mammoth.extractRawText({ buffer: data });
    return { mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pages: paginate(out.value) };
  }

  if (ext === "xlsx" || ext === "xls") {
    // Optional peer: SheetJS carries upstream npm-audit advisories, so a fresh
    // install stays clean and spreadsheet users opt in explicitly.
    const XLSX = await import("xlsx").catch(() => {
      // The npm registry's xlsx is frozen at 0.18.5, which has known advisories; SheetJS ships fixed versions from its CDN.
      throw new Error('spreadsheet parsing needs the optional "xlsx" package: npm install https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz');
    });
    const wb = XLSX.read(data, { type: "buffer" });
    const sheets = wb.SheetNames.map((n) => `## Sheet: ${n}\n${XLSX.utils.sheet_to_csv(wb.Sheets[n]!)}`);
    return { mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pages: paginate(sheets.join("\n\n")) };
  }

  const mediaType = TEXT_TYPES[ext];
  if (mediaType) return { mediaType, pages: paginate(data.toString("utf8")) };

  // Unknown extension: accept it if it decodes as reasonable UTF-8 text.
  const text = data.toString("utf8");
  const junk = [...text.slice(0, 2000)].filter((c) => c === "�").length;
  if (junk > 5) {
    throw new Error(`unsupported file type ".${ext}" — supported: pdf, docx, xlsx, images (jpg, png, gif, webp), and text formats (${Object.keys(TEXT_TYPES).join(", ")})`);
  }
  return { mediaType: "text/plain", pages: paginate(text) };
}
