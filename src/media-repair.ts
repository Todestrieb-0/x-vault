import type { App, TFile, Vault } from "obsidian";
import type { XClipperSettings } from "./constants";
import { downloadMedia } from "./media";
import type { MediaRequest } from "./media";
import type { CreatedFile } from "./note-storage";
import type { MediaResult, PostData, SourceMedia } from "./types";

interface MissingMedia { post: PostData; item: SourceMedia; text: string; size: string; }

function pathname(url: string): string {
	try { return new URL(url).pathname; } catch { return ""; }
}
function resolve(app: App, path: string, note: TFile): TFile | null {
	return app.vault.getAbstractFileByPath(path) as TFile | null ?? app.metadataCache.getFirstLinkpathDest?.(path, note.path) ?? null;
}

// Look for "download failed" links and for embeds of this plugin's files that no longer exist.
function inspect(app: App, note: TFile, content: string, posts: PostData[]): { missing: MissingMedia[]; folder?: string } {
	const missing: MissingMedia[] = [];
	let folder: string | undefined;
	const add = (text: string, size: string, matches: (post: PostData, item: SourceMedia) => boolean): void => {
		for (const post of posts) {
			const item = post.media.find((media) => matches(post, media));
			if (!item) continue;
			if (!missing.some((other) => other.text === text)) missing.push({ post, item, text, size });
			return;
		}
	};
	for (const [text, label, index, url] of content.matchAll(/\[(Image|Video) (\d+) \(download failed\)\]\(<([^>\n]+)>\)/g)) {
		const kind = label === "Image" ? "image" : "video";
		add(text, "", (_post, item) => item.kind === kind && item.index === Number(index) && pathname(item.sourceUrl) === pathname(url));
	}
	for (const [text, path, size = ""] of content.matchAll(/!\[\[([^\]|\n]+)(\|[^\]\n]*)?\]\]/g)) {
		const name = path.match(/(?:^|\/)post_(\d+)_(image|video)_(\d+)(?:_\d+)?\.[a-z0-9]+$/i);
		if (!name) continue;
		const file = resolve(app, path, note);
		if (file) folder ??= file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
		else add(text, size, (post, item) => post.id === name[1] && item.kind === name[2].toLowerCase() && item.index === Number(name[3]));
	}
	return { missing, folder };
}

// Download only what a saved note lacks, next to its other media, and replace just those links.
// Files that end up unused stay in `created`, so the caller can roll them back.
export async function repairMedia(app: App, note: TFile, posts: PostData[], settings: XClipperSettings, ensureFolder: (path: string) => Promise<void>, created: CreatedFile[], signal: AbortSignal, request?: MediaRequest): Promise<MediaResult[]> {
	const vault: Vault = app.vault;
	const { missing, folder } = inspect(app, note, await vault.cachedRead(note), posts);
	const results: MediaResult[] = [];
	const replacements: { text: string; embed: string; path: string }[] = [];
	for (const { post, item, text, size } of missing) {
		if (signal.aborted) return results;
		const batch = await downloadMedia({ ...post, media: [item] }, settings, vault, ensureFolder, request, signal, undefined, folder);
		created.push(...batch.createdFiles);
		results.push(...batch.items);
		const path = batch.items[0]?.localPath;
		if (path) replacements.push({ text, embed: `![[${path}${size}]]`, path });
	}
	if (!replacements.length || signal.aborted) return results;
	const used = new Set<string>();
	await vault.process(note, (current) => {
		used.clear();
		let next = current;
		for (const { text, embed, path } of replacements) {
			if (!next.includes(text)) continue;
			next = next.replace(text, () => embed);
			used.add(path);
		}
		return next;
	});
	created.splice(0, created.length, ...created.filter(({ path }) => !used.has(path)));
	return results.filter((item) => !item.localPath || used.has(item.localPath));
}
