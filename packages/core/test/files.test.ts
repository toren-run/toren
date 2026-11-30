import { expect, test } from "vitest";
import { fileManifest, imageIdsIn, isImage, type StoredFile } from "../src/files.js";

const doc: StoredFile = { id: "aaaaaaaaaaaaaaaa", name: "report.pdf", mediaType: "application/pdf", bytes: 10, pages: ["p1", "p2"] };
const img: StoredFile = { id: "bbbbbbbbbbbbbbbb", name: "photo_7.jpg", mediaType: "image/jpeg", bytes: 10, pages: [] };

test("manifest names the right tool and marks images so the loop can find them", () => {
  const m = fileManifest([doc, img]);
  expect(m).toContain("report.pdf (file_id: aaaaaaaaaaaaaaaa, 2 pages)");
  expect(m).toContain("photo_7.jpg (file_id: bbbbbbbbbbbbbbbb, image)");
  expect(m).toContain("read_attachment");
  expect(m).not.toContain("read_file");
  expect(imageIdsIn(`look at this${m}`)).toEqual(["bbbbbbbbbbbbbbbb"]);
});

test("document-only manifests never mention images; image-only never mention the read tool", () => {
  expect(fileManifest([doc])).not.toContain("Images");
  expect(fileManifest([img])).not.toContain("read_attachment");
  expect(imageIdsIn(fileManifest([doc]))).toEqual([]);
  expect(fileManifest([])).toBe("");
});

test("isImage covers exactly the provider-supported types", () => {
  for (const t of ["image/jpeg", "image/png", "image/gif", "image/webp"]) expect(isImage(t)).toBe(true);
  for (const t of ["image/svg+xml", "image/heic", "application/pdf"]) expect(isImage(t)).toBe(false);
});
