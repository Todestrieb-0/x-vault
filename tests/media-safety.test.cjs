const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, plain, post, fileBytes } = require('./helpers.cjs');

const image = { kind: 'image', index: 1, sourceUrl: 'https://pbs.twimg.com/media/a.jpg' };
const video = { kind: 'video', index: 1, sourceUrl: 'https://video.twimg.com/a.mp4' };
const ok = (type = 'image/jpeg', headers = {}, size) => ({ status: 200, headers: { 'Content-Type': type, ...headers }, arrayBuffer: fileBytes(type, size) });
const raw = (bytes, type) => ({ status: 200, headers: { 'Content-Type': type }, arrayBuffer: new Uint8Array(Buffer.from(bytes)).buffer });
async function download(replies, item = image) {
	const h = harness(), plugin = new h.Plugin(), calls = [], waits = [];
	const result = await h.downloadMedia(post({ media: [item] }), plugin.settings, h.vault, path => plugin.ensureFolderExists(path, []), async url => {
		calls.push(new URL(url).searchParams.get('name'));
		const reply = typeof replies === 'function' ? replies(url) : replies[Math.min(calls.length, replies.length) - 1];
		if (reply instanceof Error) throw reply;
		return reply;
	}, undefined, async ms => { waits.push(ms); });
	return { h, item: result.items[0], calls, waits, created: result.createdFiles.length };
}

test('files are recognized by their content for every supported format', async () => {
	for (const [type, ext, item] of [['image/jpeg', 'jpg', image], ['image/png', 'png', image], ['image/gif', 'gif', image], ['image/webp', 'webp', image], ['image/avif', 'avif', image],
		['video/mp4', 'mp4', video], ['video/quicktime', 'mov', video], ['video/webm', 'webm', video]]) {
		const { item: saved, h } = await download([ok(type)], item);
		assert.equal(saved.status, 'downloaded', type); assert(saved.localPath.endsWith('.' + ext));
		assert.equal(h.mediaExtension(item.kind === 'image' ? 'video' : 'image', fileBytes(type)), undefined, type);
	}
	const mislabeled = await download([{ ...ok('image/png'), headers: { 'content-type': 'image/jpeg' } }]);
	assert(mislabeled.item.localPath.endsWith('.png'));
});

test('pages and truncated files presented as images are never saved', async () => {
	for (const reply of [raw('<html>not a photo</html>', 'image/jpeg'), raw('', 'image/jpeg'), raw([0xff], 'image/jpeg'), ok('image/jpeg', { 'Content-Length': '999999' })]) {
		const { item, created, calls, h } = await download([reply]);
		assert.equal(item.status, 'failed'); assert.equal(created, 0); assert.deepEqual(calls, ['orig', 'orig']); assert.equal(h.files.size, 1);
	}
	assert.equal((await download([ok('image/jpeg', { 'Content-Length': '999999' }), ok()])).item.status, 'downloaded');
	assert.equal((await download([ok('image/jpeg', { 'Content-Length': '12' })])).item.status, 'downloaded');
	// The length of a compressed response says nothing about the file.
	assert.equal((await download([ok('image/jpeg', { 'Content-Length': '99', 'Content-Encoding': 'gzip' })])).item.status, 'downloaded');
	const page = await download([raw('<html>', 'text/html')]);
	assert.equal(page.calls.length, 1); assert.match(page.item.error, /content type/);
});

test('a smaller image is used only when the original does not exist', async () => {
	const gone = { status: 404, headers: {}, arrayBuffer: new ArrayBuffer(0) };
	const smaller = await download([gone, ok()]);
	assert.deepEqual(smaller.calls, ['orig', '4096x4096']); assert.equal(smaller.item.reduced, true); assert.equal(smaller.waits.length, 0);
	const none = await download([gone]);
	assert.deepEqual(none.calls, ['orig', '4096x4096', null]); assert.equal(none.item.status, 'failed'); assert.match(none.item.error, /404/);
	const busy = await download([{ ...gone, status: 503 }]);
	assert.deepEqual(busy.calls, ['orig', 'orig']); assert.deepEqual(busy.waits, [2000]); assert.equal(busy.item.status, 'failed');
	const recovered = await download([Error('offline'), ok()]);
	assert.equal(recovered.item.status, 'downloaded'); assert.equal(recovered.item.reduced, undefined);
	assert.equal((await download([gone], video)).calls.length, 1);
});

test('responses that do not identify the post are rejected', async () => {
	const h = harness(), ref = { screenName: 'a', statusId: '5' };
	assert.throws(() => h.normalizePostResponse({ tweet: { text: 'x' } }, 'fx', ref), /identify/);
	assert.throws(() => h.normalizePostResponse({ text: 'x' }, 'vx', ref), /identify/);
	await assert.rejects(h.fetchPostData(ref, async url => url.includes('fxtwitter') ? { status: 404, json: {} } : { status: 200, json: { text: 'another post' } }, async () => {}), /identify/);
});

test('a server that never answers does not block the post', async () => {
	const h = harness(), plugin = new h.Plugin(), limits = [];
	h.timers.setTimeout = (callback, ms) => { limits.push(ms); setImmediate(callback); return 1; };
	h.setRequest(() => new Promise(() => {}));
	for (let i = 0; i < 2; i++) await assert.rejects(plugin.clipPost(post().url, false, ''), /in time/);
	assert.deepEqual(limits.slice(0, 6), [20000, 2000, 20000, 20000, 2000, 20000]);
	assert.equal(plugin.inProgress.size, 0); assert.equal(h.files.size, 1);
	const stalled = await h.downloadMedia(post({ media: [image] }), plugin.settings, h.vault, async () => {}, () => new Promise(() => {}), undefined, async () => {});
	assert.match(stalled.items[0].error, /in time/); assert(limits.includes(60000));
});

function setup(count = 2) {
	const h = harness(), plugin = new h.Plugin(), state = { fail: () => false, media: [] };
	plugin.settings.copyPathToClipboard = false;
	h.timers.setTimeout = (callback, ms) => { if (ms === 2000) setImmediate(callback); return 1; };
	h.setRequest(async ({ url }) => {
		if (url.includes('twimg.com')) { state.media.push(url); return state.fail(url) ? { status: 404, headers: {}, arrayBuffer: new ArrayBuffer(0) } : ok(); }
		return { status: 200, json: { tweet: { id: post().id, text: 'Hi', author: { name: 'Alice', screen_name: 'alice' }, media: { photos: Array.from({ length: count }, (_, i) => ({ url: `https://pbs.twimg.com/media/p${i + 1}.jpg` })) } } } };
	});
	return { h, state, plugin, save: () => plugin.clipPost(post().url, false, ''), note: () => h.vault.getMarkdownFiles()[0] };
}

test('saving again recovers only failed media and keeps edits', async () => {
	const { h, state, save, note } = setup();
	state.fail = url => url.includes('p2'); await save();
	assert(note().content.includes('Image 2 (download failed)'));
	note().content = 'MY INTRO $& $1\n' + note().content + '\nMY EDIT'; const before = note().content;
	state.media.length = 0; await save();
	assert.equal(note().content, before); assert(h.notices.some(n => /could not be recovered.*404/.test(n)));
	state.fail = () => false; state.media.length = 0; await save();
	assert.deepEqual(state.media, ['https://pbs.twimg.com/media/p2.jpg?name=orig']);
	assert.equal(note().content, before.replace(/\[Image 2 \(download failed\)\]\(<[^>]*>\)/, () => '![[X_Posts/attachments/post_123456789_image_2.jpg]]'));
	assert(h.notices.some(n => n.includes('Recovered 1'))); assert.equal(h.vault.getMarkdownFiles().length, 1);
	state.media.length = 0; await save(); assert.equal(state.media.length, 0);
});

test('missing files return next to the other media of an organized note', async () => {
	const { h, state, plugin, save, note } = setup();
	await save(); await plugin.ensureFolderExists('AV/S1/media', []);
	const first = 'X_Posts/attachments/post_123456789_image_1.jpg', second = first.replace('_1.jpg', '_2.jpg');
	const file = h.files.get(first); h.files.delete(first); file.path = 'AV/S1/media/post_123456789_image_1.jpg'; h.files.set(file.path, file);
	note().content = note().content.replace(first, file.path).replace(`![[${second}]]`, `![[${second}|300]]`); h.files.delete(second);
	state.media.length = 0; await save();
	assert.equal(state.media.length, 1); assert(h.files.has('AV/S1/media/post_123456789_image_2.jpg'));
	assert(note().content.includes('![[AV/S1/media/post_123456789_image_2.jpg|300]]')); assert(!h.files.has(second));
});

test('a recovered file is discarded when the note changed or could not be written', async () => {
	for (const kind of ['edited', 'error']) {
		const { h, state, save, note } = setup(1);
		state.fail = () => true; await save(); state.fail = () => false;
		const process = h.vault.process;
		h.vault.process = async (file, fn) => { if (kind === 'error') throw Error('disk full'); file.content = 'My own text'; return process.call(h.vault, file, fn); };
		if (kind === 'error') await assert.rejects(save(), /disk full/); else await save();
		assert(![...h.files.keys()].some(path => path.endsWith('.jpg')), kind);
		if (kind === 'edited') assert.equal(note().content, 'My own text');
	}
});
