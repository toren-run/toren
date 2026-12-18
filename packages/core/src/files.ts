import { createHash } from "node:crypto";
import type pg from "pg";
import { toJsonb } from "./events.js";

/**
 * Deployment-wide file store: raw bytes plus parsed text, keyed by content
 * hash. Parsing happens once at upload; agents read the parsed pages through
 * the read_attachment builtin, and every read is recorded with keyed idempotency,
 * so replay never re-reads and a 200-page document never floods a context
 * window — the agent pages through it.
 */

export interface StoredFile {
  id: string;
  name: string;
  mediaType: string;
  bytes: number;
  pages: string[];
}

export class PgFiles {
  constructor(private pool: pg.Pool) {}

  async put(file: { name: string; mediaType: string; data: Buffer; pages: string[] }): Promise<StoredFile> {
    const id = createHash("sha256").update(file.data).digest("hex").slice(0, 16);
    await this.pool.query(
      `INSERT INTO toren_control.files (id, name, media_type, bytes, pages, data)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [id, file.name, file.mediaType, file.data.length, toJsonb(file.pages), file.data],
    );
    return { id, name: file.name, mediaType: file.mediaType, bytes: file.data.length, pages: file.pages };
  }

  /** Raw bytes, for channel delivery (Telegram uploads etc.). */
  async getData(id: string): Promise<{ name: string; mediaType: string; data: Buffer } | null> {
    const r = await this.pool.query(
      `SELECT name, media_type, data FROM toren_control.files WHERE id = $1`,
      [id],
    );
    const row = r.rows[0];
    if (!row || !row.data) return null;
    return { name: row.name, mediaType: row.media_type, data: row.data };
  }

  async get(id: string): Promise<StoredFile | null> {
    const r = await this.pool.query(
      `SELECT id, name, media_type, bytes, pages FROM toren_control.files WHERE id = $1`,
      [id],
    );
    const row = r.rows[0];
    if (!row) return null;
    return { id: row.id, name: row.name, mediaType: row.media_type, bytes: row.bytes, pages: row.pages };
  }
}

/** Image media types every supported provider accepts in a user turn. */
export const IMAGE_MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function isImage(mediaType: string): boolean {
  return IMAGE_MEDIA_TYPES.has(mediaType);
}

/**
 * The manifest appended to a run input or session message for its
 * attachments. Documents are read page by page with read_attachment; images
 * are marked "(file_id: X, image)" and the loop puts them into the user turn
 * itself, so the model sees them without a tool call. The marker format is
 * parsed by imageIdsIn below: change both together.
 */
export function fileManifest(files: StoredFile[]): string {
  if (files.length === 0) return "";
  const lines = files.map((f) => isImage(f.mediaType)
    ? `- ${f.name} (file_id: ${f.id}, image)`
    : `- ${f.name} (file_id: ${f.id}, ${f.pages.length} page${f.pages.length === 1 ? "" : "s"})`);
  const hasDocs = files.some((f) => !isImage(f.mediaType));
  const hasImages = files.some((f) => isImage(f.mediaType));
  const notes = [
    ...(hasImages ? ["Images are included in this message."] : []),
    ...(hasDocs ? ["Read documents with the read_attachment tool."] : []),
  ];
  return `\n\n[Attached files:\n${lines.join("\n")}\n${notes.join(" ")}]`;
}

/** File ids of image attachments referenced by a manifest inside a message, in order. */
export function imageIdsIn(text: string): string[] {
  return [...text.matchAll(/\(file_id: ([0-9a-f]{16}), image\)/g)].map((m) => m[1]!);
}
