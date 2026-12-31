import { requestUrl, TFile, normalizePath } from "obsidian";
import type { Vault } from "obsidian";
import type { XClipperSettings } from "./constants";
import type { CreatedFile } from "./note-storage";
import { retryDelay, withTimeout } from "./post-source";
import type { Delay } from "./post-source";
import { errorMessage } from "./types";
import type { MediaResult, PostData, SourceMedia } from "./types";

export function mediaUrl(value: string): string {
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password || url.port || !(url.hostname === "twimg.com" || url.hostname.endsWith(".twimg.com"))) throw new Error("Media URL must use HTTPS on a trusted twimg.com host");
	return url.href;
}
// Without name=orig, X serves photos at its medium size (1200px at most).
function originalImageUrl(value: string): string {
	const url = new URL(value);
	if (url.hostname === "pbs.twimg.com" && url.pathname.startsWith("/media/")) url.searchParams.set("name", "orig");
	return url.href;
}
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
function checkType(item: SourceMedia, contentType: string): void {
	const mime = contentType.split(";")[0].trim().toLowerCase();
	if (mime && mime !== "application/octet-stream" && !(item.kind === "image" ? IMAGE_TYPES : VIDEO_TYPES).has(mime)) throw new Error(`Unexpected media content type: ${mime}`);
}
// Recognize the file by its first bytes, whatever the server or the URL says.
export function mediaExtension(kind: SourceMedia["kind"], buffer: ArrayBuffer): string | undefined {
	const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 12));
	const text = (start: number, end: number): string => String.fromCharCode(...bytes.slice(start, end));
	const box = text(4, 8);
	if (kind === "image") {
		if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
		if (text(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
		if (text(0, 6) === "GIF87a" || text(0, 6) === "GIF89a") return "gif";
		if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "webp";
		return box === "ftyp" && ["avif", "avis", "mif1", "msf1"].includes(text(8, 12)) ? "avif" : undefined;
	}
	if (box === "ftyp") return text(8, 12) === "qt  " ? "mov" : ["avif", "avis", "mif1", "msf1"].includes(text(8, 12)) ? undefined : "mp4";
	if (text(0, 4) === "\x1a\x45\xdf\xa3") return "webm";
	return ["moov", "mdat", "wide"].includes(box) ? "mov" : undefined;
}
class UnavailableError extends Error {}
class PermanentError extends Error {}
export type MediaRequest = (url: string) => Promise<{ status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }>;
type MediaResponse = Awaited<ReturnType<MediaRequest>>;
const MEDIA_TIMEOUT = { image: 60000, video: 600000 };

function readMedia(item: SourceMedia, response: MediaResponse): { buffer: ArrayBuffer; ext: string } {
	const { status, headers } = response;
	if ([400, 403, 404, 410].includes(status)) throw new UnavailableError(`Media server returned ${status}`);
	if (status !== 200) throw new Error(`Media server returned ${status}`);
	const header = (key: string): string => Object.entries(headers).find(([name]) => name.toLowerCase() === key)?.[1] || "";
	try { checkType(item, header("content-type")); } catch (error) { throw new PermanentError(errorMessage(error)); }
	const buffer = response.arrayBuffer;
	if (!buffer.byteLength) throw new Error("Media response is empty");
	// The length of a compressed response is not the length of the file.
	if (!header("content-encoding") && Number(header("content-length")) > buffer.byteLength) throw new Error("Media download is incomplete");
	const ext = mediaExtension(item.kind, buffer);
	if (!ext) throw new Error(`Media response is not a valid ${item.kind}`);
	return { buffer, ext };
}

// Temporary problems are retried at the same size; a smaller size is used only when the original does not exist.
async function fetchMedia(item: SourceMedia, request: MediaRequest, delay: Delay, signal?: AbortSignal): Promise<{ buffer: ArrayBuffer; ext: string; reduced: boolean } | undefined> {
	const source = mediaUrl(item.sourceUrl);
	const original = item.kind === "image" ? originalImageUrl(source) : source;
	const urls = new Set([original]);
	if (original !== source || new URL(original).searchParams.get("name") === "orig") {
		const large = new URL(original);
		large.searchParams.set("name", "4096x4096");
		urls.add(large.href).add(source);
	}
	let unavailable: unknown;
	for (const url of urls) {
		for (let attempt = 0; ; attempt++) {
			try {
				const response = await withTimeout(request(url), MEDIA_TIMEOUT[item.kind]);
				if (signal?.aborted) return undefined;
				return { ...readMedia(item, response), reduced: url !== original };
			} catch (error) {
				if (signal?.aborted) return undefined;
				if (error instanceof UnavailableError) { unavailable ??= error; break; }
				if (error instanceof PermanentError || attempt === 1) throw error;
				await delay(2000, signal);
				if (signal?.aborted) return undefined;
			}
		}
	}
	throw unavailable;
}
export async function downloadMedia(post: PostData, settings: XClipperSettings, vault: Vault, ensureFolder: (path: string) => Promise<void>, request: MediaRequest = (url) => requestUrl({ url, method: "GET", throw: false }), signal?: AbortSignal, delay: Delay = retryDelay, targetFolder?: string): Promise<{ items: MediaResult[]; createdFiles: CreatedFile[] }> {
	const items: MediaResult[] = [];
	const createdFiles: CreatedFile[] = [];
	const folder = targetFolder ?? normalizePath(settings.postsFolder ? `${settings.postsFolder}/attachments` : "attachments");
	for (const item of post.media) {
		// Return already-created files so the caller can roll them back on unload.
		if (signal?.aborted) break;
		if (!(item.kind === "image" ? settings.downloadImages : settings.downloadVideos)) { items.push({ ...item, status: "skipped" }); continue; }
		try {
			const media = await fetchMedia(item, request, delay, signal);
			if (!media) break;
			const { buffer, ext, reduced } = media;
			await ensureFolder(folder);
			const base = `${folder ? `${folder}/` : ""}post_${post.id}_${item.kind}_${item.index}`;
			let saved: TFile | undefined;
			for (let suffix = 0; suffix < 100; suffix++) {
				if (signal?.aborted) return { items, createdFiles };
				const path = `${base}${suffix ? `_${suffix}` : ""}.${ext}`;
				if (vault.getAbstractFileByPath(path)) continue;
				try { saved = await vault.createBinary(path, buffer); break; }
				catch (error) { if (!vault.getAbstractFileByPath(path)) throw error; }
			}
			if (!saved) throw new Error("Could not find an unused media filename");
			createdFiles.push({ file: saved, path: saved.path, mtime: saved.stat.mtime, size: saved.stat.size });
			items.push({ ...item, status: "downloaded", localPath: saved.path, ...(reduced ? { reduced } : {}) });
		} catch (error) { items.push({ ...item, status: "failed", error: errorMessage(error) }); }
	}
	return { items, createdFiles };
}
