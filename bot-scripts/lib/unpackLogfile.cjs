// @ts-check

const { spawn } = require("node:child_process");
const {
	closeSync,
	createReadStream,
	createWriteStream,
	fstatSync,
	mkdtempSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
} = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createGunzip, createInflateRaw } = require("node:zlib");

// Plaintext logfiles may be up to 2 GB, but compressing one that large is a
// sign that something other than a driver log was uploaded
const MAX_ARCHIVE_SIZE = 250 * 1024 * 1024;
const MAX_LOGFILE_SIZE = 2 * 1024 * 1024 * 1024;
const MAX_LAYERS = 5;
const MAX_TAR_NAME_HEADER_SIZE = 1024 * 1024;

/**
 * The upload cannot be unpacked into a logfile: it is corrupted, encrypted,
 * too large or in an unsupported format
 */
class UnpackError extends Error {}

/** @typedef {"gzip" | "bzip2" | "xz" | "zstd" | "zip" | "tar" | "7z" | "rar"} ArchiveKind */

/**
 * @typedef {object} ArchiveEntry
 * @property {string} name
 * @property {number} size - Uncompressed size in bytes
 */

/**
 * @param {Uint8Array} header
 * @param {number[]} bytes
 * @param {number} [offset]
 */
function hasBytes(header, bytes, offset = 0) {
	return bytes.every((byte, i) => header[offset + i] === byte);
}

/**
 * Detects archives and compressed files by their magic bytes
 * @param {Uint8Array} header - The first 512 bytes of the file
 * @returns {ArchiveKind | undefined}
 */
function archiveKind(header) {
	if (hasBytes(header, [0x1f, 0x8b])) return "gzip";
	if (hasBytes(header, [0x42, 0x5a, 0x68])) return "bzip2";
	if (hasBytes(header, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return "xz";
	if (hasBytes(header, [0x28, 0xb5, 0x2f, 0xfd])) return "zstd";
	if (
		hasBytes(header, [0x50, 0x4b, 0x03, 0x04])
		// Empty zip archives consist of the end of central directory record only
		|| hasBytes(header, [0x50, 0x4b, 0x05, 0x06])
	) {
		return "zip";
	}
	if (hasBytes(header, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "7z";
	if (hasBytes(header, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return "rar";
	// "ustar" magic of POSIX and GNU tar headers
	if (hasBytes(header, [0x75, 0x73, 0x74, 0x61, 0x72], 257)) return "tar";
}

/**
 * @param {string} path
 */
function readHeader(path) {
	const header = new Uint8Array(512);
	const fd = openSync(path, "r");
	try {
		readSync(fd, header);
	} finally {
		closeSync(fd);
	}
	return header;
}

/**
 * Fails a stream once more than `max` bytes passed through it
 * @param {number} max
 */
function sizeLimit(max) {
	let size = 0;
	return new Transform({
		transform(chunk, _encoding, callback) {
			size += chunk.length;
			if (size > max) {
				callback(
					new UnpackError(
						`The logfile is larger than ${
							max / 1024 / 1024
						} MB after unpacking`,
					),
				);
			} else {
				callback(null, chunk);
			}
		},
	});
}

/**
 * Writes the output of a stream chain to `dest`, limited to the maximum
 * logfile size
 * @param {string} dest
 * @param {NodeJS.ReadableStream} source
 * @param {NodeJS.ReadWriteStream[]} transforms
 */
async function writeUnpacked(dest, source, ...transforms) {
	try {
		await pipeline([
			source,
			...transforms,
			sizeLimit(MAX_LOGFILE_SIZE),
			createWriteStream(dest),
		]);
	} catch (e) {
		// zlib reports corrupted or truncated data with Z_* error codes
		if (
			e instanceof Error
			&& "code" in e
			&& typeof e.code === "string"
			&& e.code.startsWith("Z_")
		) {
			throw new UnpackError(
				`The compressed data is corrupted: ${e.message}`,
				{
					cause: e,
				},
			);
		}
		throw e;
	}
}

/**
 * @param {string} path
 * @param {number} start
 * @param {number} length
 */
function readRange(path, start, length) {
	// createReadStream rejects an end before the start, which an empty range needs
	if (length === 0) return Readable.from([]);
	return createReadStream(path, { start, end: start + length - 1 });
}

/**
 * Decompresses a single-stream format with the matching command line tool,
 * which the GitHub runners ship
 * @param {"bzip2" | "xz" | "zstd"} tool
 * @param {string} path
 * @param {string} dest
 */
async function decompressWithTool(tool, path, dest) {
	const child = spawn(tool, ["-dc", path], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	/** @type {Promise<number | null>} */
	const exited = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	try {
		const [, code] = await Promise.all([
			writeUnpacked(dest, child.stdout),
			exited,
		]);
		if (code !== 0) {
			throw new UnpackError(
				`${tool} failed to decompress: ${stderr.trim()}`,
			);
		}
	} catch (e) {
		child.kill();
		throw e;
	}
}

const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const ZIP64_MARKER = 0xffffffff;

/**
 * @typedef {ArchiveEntry & {
 * 	compressedSize: number;
 * 	method: number;
 * 	flags: number;
 * 	localHeaderOffset: number;
 * }} ZipEntry
 */

/**
 * Replaces 32-bit fields that are set to the ZIP64 marker with the 64-bit
 * values from the ZIP64 extra field
 * @param {Buffer} extra
 * @param {ZipEntry} entry
 */
function applyZip64Extra(extra, entry) {
	for (let pos = 0; pos + 4 <= extra.length;) {
		const id = extra.readUInt16LE(pos);
		const length = extra.readUInt16LE(pos + 2);
		if (id === 0x0001) {
			let field = pos + 4;
			// The spec defines this order and omits fields that are not marked
			for (const key of /** @type {const} */ ([
				"size",
				"compressedSize",
				"localHeaderOffset",
			])) {
				if (entry[key] !== ZIP64_MARKER) continue;
				if (field + 8 > pos + 4 + length) break;
				entry[key] = Number(extra.readBigUInt64LE(field));
				field += 8;
			}
		}
		pos += 4 + length;
	}
}

/**
 * Reads the file entries from the central directory of a zip archive
 * @param {number} fd
 * @param {number} fileSize
 * @returns {ZipEntry[]}
 */
function listZipEntries(fd, fileSize) {
	const corrupted = () =>
		new UnpackError("The zip archive is incomplete or corrupted");

	// The end of central directory record is 22 bytes plus a comment of up to
	// 64 KiB
	const tailSize = Math.min(fileSize, 22 + 0xffff);
	const tail = Buffer.alloc(tailSize);
	readSync(fd, tail, 0, tailSize, fileSize - tailSize);
	const eocd = tail.lastIndexOf(ZIP_END_OF_CENTRAL_DIRECTORY);
	if (eocd < 0 || eocd + 22 > tailSize) throw corrupted();

	const count = tail.readUInt16LE(eocd + 10);
	const directorySize = tail.readUInt32LE(eocd + 12);
	const directoryOffset = tail.readUInt32LE(eocd + 16);
	if (count === 0xffff || directoryOffset === ZIP64_MARKER) {
		throw new UnpackError(
			"ZIP64 archives with that many entries are not supported",
		);
	}
	if (directoryOffset + directorySize > fileSize) throw corrupted();

	const directory = Buffer.alloc(directorySize);
	readSync(fd, directory, 0, directorySize, directoryOffset);

	/** @type {ZipEntry[]} */
	const entries = [];
	let pos = 0;
	for (let i = 0; i < count; i++) {
		if (
			pos + 46 > directorySize
			|| directory.readUInt32LE(pos) !== ZIP_CENTRAL_HEADER
		) {
			throw corrupted();
		}
		const nameLength = directory.readUInt16LE(pos + 28);
		const extraLength = directory.readUInt16LE(pos + 30);
		const commentLength = directory.readUInt16LE(pos + 32);
		const nameEnd = pos + 46 + nameLength;
		/** @type {ZipEntry} */
		const entry = {
			name: directory.toString("utf8", pos + 46, nameEnd),
			flags: directory.readUInt16LE(pos + 8),
			method: directory.readUInt16LE(pos + 10),
			compressedSize: directory.readUInt32LE(pos + 20),
			size: directory.readUInt32LE(pos + 24),
			localHeaderOffset: directory.readUInt32LE(pos + 42),
		};
		applyZip64Extra(
			directory.subarray(nameEnd, nameEnd + extraLength),
			entry,
		);
		if (!entry.name.endsWith("/")) entries.push(entry);
		pos = nameEnd + extraLength + commentLength;
	}
	return entries;
}

/**
 * @param {string} path
 * @param {number} fd
 * @param {ZipEntry} entry
 * @param {string} dest
 */
async function extractZipEntry(path, fd, entry, dest) {
	if (entry.flags & 0x01) {
		throw new UnpackError("The zip archive is password-protected");
	}
	if (entry.method !== 0 && entry.method !== 8) {
		throw new UnpackError(
			`The zip archive uses an unsupported compression method (${entry.method})`,
		);
	}
	const localHeader = Buffer.alloc(30);
	readSync(fd, localHeader, 0, 30, entry.localHeaderOffset);
	if (localHeader.readUInt32LE(0) !== ZIP_LOCAL_HEADER) {
		throw new UnpackError("The zip archive is incomplete or corrupted");
	}
	// The local header has its own name and extra field lengths, which can
	// differ from the central directory
	const dataStart =
		entry.localHeaderOffset
		+ 30
		+ localHeader.readUInt16LE(26)
		+ localHeader.readUInt16LE(28);
	const data = readRange(path, dataStart, entry.compressedSize);
	if (entry.method === 8) {
		await writeUnpacked(dest, data, createInflateRaw());
	} else {
		await writeUnpacked(dest, data);
	}
}

/**
 * @param {Buffer} field
 */
function tarString(field) {
	const end = field.indexOf(0);
	return field.toString("utf8", 0, end < 0 ? field.length : end);
}

/**
 * Parses an octal tar number, or a base-256 one for sizes over 8 GB
 * @param {Buffer} field
 */
function tarNumber(field) {
	if (field[0] & 0x80) {
		let value = field[0] & 0x7f;
		for (let i = 1; i < field.length; i++) value = value * 256 + field[i];
		return value;
	}
	const value = parseInt(tarString(field).trim() || "0", 8);
	if (!(value >= 0)) {
		throw new UnpackError("The tar archive is corrupted");
	}
	return value;
}

const PAX_PATH = /(?:^|\n)\d+ path=([^\n]*)\n/;

/**
 * @param {number} fd
 * @param {number} offset
 * @param {number} size
 */
function readTarData(fd, offset, size) {
	const data = Buffer.alloc(size);
	readSync(fd, data, 0, size, offset);
	return data;
}

/** @typedef {ArchiveEntry & { offset: number }} TarEntry */

/**
 * Reads the regular file entries of a tar archive
 * @param {number} fd
 * @param {number} fileSize
 * @returns {TarEntry[]}
 */
function listTarEntries(fd, fileSize) {
	/** @type {TarEntry[]} */
	const entries = [];
	const header = Buffer.alloc(512);
	/** @type {string | undefined} */
	let longName;
	let offset = 0;
	while (offset + 512 <= fileSize) {
		readSync(fd, header, 0, 512, offset);
		if (header.every((byte) => byte === 0)) break;

		const type = String.fromCharCode(header[156]);
		const size = tarNumber(header.subarray(124, 136));
		const dataOffset = offset + 512;
		if (dataOffset + size > fileSize) {
			throw new UnpackError("The tar archive is incomplete");
		}

		// GNU long name and PAX extended headers carry the next entry's name
		if (
			(type === "L" || type === "x")
			&& size > MAX_TAR_NAME_HEADER_SIZE
		) {
			throw new UnpackError("The tar archive is corrupted");
		}
		if (type === "L") {
			longName = tarString(readTarData(fd, dataOffset, size));
		} else if (type === "x") {
			const pax = readTarData(fd, dataOffset, size).toString("utf8");
			longName = PAX_PATH.exec(pax)?.[1] ?? longName;
		} else {
			if (type === "0" || type === "\0" || type === "7") {
				let name = tarString(header.subarray(0, 100));
				// Only POSIX ustar headers use the prefix field for long paths
				const prefix =
					header.toString("latin1", 257, 263) === "ustar\0"
						? tarString(header.subarray(345, 500))
						: "";
				if (prefix) name = `${prefix}/${name}`;
				entries.push({
					name: longName ?? name,
					size,
					offset: dataOffset,
				});
			}
			longName = undefined;
		}
		offset = dataOffset + Math.ceil(size / 512) * 512;
	}
	return entries;
}

/**
 * Replaces control characters in an archive member name, so a name cannot
 * start a new line in the workflow log
 * @param {string} name
 */
function printableName(name) {
	return name.replace(/[\p{Cc}\u2028\u2029]/gu, "?");
}

/**
 * @param {string} name
 */
function isJunkEntry(name) {
	// macOS zips contain resource-fork copies of each file
	return name.startsWith("__MACOSX/") || basename(name).startsWith("._");
}

/**
 * @param {string} name
 */
function looksLikeLogfile(name) {
	// Rotated logs may be compressed or numbered, like zwavejs_2025-08-26.log.gz
	// or zwavejs.log.1
	return /\.(log|txt)(\.\d+)?$/i.test(
		name.replace(/\.(gz|bz2|xz|zst)$/i, ""),
	);
}

/**
 * Picks the logfile to analyze from the entries of an archive
 * @template {ArchiveEntry} T
 * @param {T[]} entries
 * @returns {T | undefined} - undefined when the archive contains no files
 */
function pickLogfileEntry(entries) {
	let candidates = entries.filter((e) => !isJunkEntry(e.name));
	const logfiles = candidates.filter((e) => looksLikeLogfile(e.name));
	if (logfiles.length > 0) candidates = logfiles;

	// Prefer the driver log when other logs are bundled along, and the active
	// logfile over rotated ones
	const driverLogs = candidates.filter((e) =>
		/zwavejs/i.test(basename(e.name)),
	);
	if (driverLogs.length > 0) candidates = driverLogs;
	const current = candidates.find((e) =>
		/zwavejs_current\.log$/i.test(e.name),
	);
	if (current) return current;

	// Filtered excerpts like a per-node log are smaller than the full log
	return candidates.reduce(
		(/** @type {T | undefined} */ largest, e) =>
			!largest || e.size > largest.size ? e : largest,
		undefined,
	);
}

/**
 * Unpacks one layer of `path` into `dest`
 * @param {Exclude<ArchiveKind, "7z" | "rar">} kind
 * @param {string} path
 * @param {string} dest
 * @returns {Promise<string>} - A description of the unpacked layer for the logs
 */
async function unpackLayer(kind, path, dest) {
	switch (kind) {
		case "gzip":
			await writeUnpacked(dest, createReadStream(path), createGunzip());
			return kind;
		case "bzip2":
		case "xz":
		case "zstd":
			await decompressWithTool(kind, path, dest);
			return kind;
	}

	const fd = openSync(path, "r");
	try {
		const fileSize = fstatSync(fd).size;
		const entries =
			kind === "zip"
				? listZipEntries(fd, fileSize)
				: listTarEntries(fd, fileSize);
		const entry = pickLogfileEntry(entries);
		if (!entry) {
			throw new UnpackError(`The ${kind} archive contains no files`);
		}
		const name = printableName(entry.name);
		if (entry.size > MAX_LOGFILE_SIZE) {
			throw new UnpackError(
				`${name} in the ${kind} archive is larger than ${
					MAX_LOGFILE_SIZE / 1024 / 1024
				} MB`,
			);
		}
		if (kind === "zip") {
			await extractZipEntry(
				path,
				fd,
				/** @type {ZipEntry} */ (entry),
				dest,
			);
		} else {
			const { offset, size } = /** @type {TarEntry} */ (entry);
			await writeUnpacked(dest, readRange(path, offset, size));
		}
		return `${kind}: ${name}`;
	} finally {
		closeSync(fd);
	}
}

/**
 * Replaces an uploaded archive or compressed file with the logfile it
 * contains. Nested layers like .tar.gz, or .log.gz files inside a zip, are
 * unpacked one after the other. Archive members are read in-process, so
 * their names never reach the file system.
 * @param {string} path
 * @returns {Promise<string[]>} - The unpacked layers, empty for plain files
 * @throws {UnpackError} when the upload cannot be unpacked
 */
async function unpackLogfile(path) {
	/** @type {string[]} */
	const layers = [];
	const dir = mkdtempSync(join(dirname(path), ".unpack-"));
	try {
		for (;;) {
			const kind = archiveKind(readHeader(path));
			if (!kind) return layers;
			if (layers.length === MAX_LAYERS) {
				throw new UnpackError(
					`The logfile is nested in more than ${MAX_LAYERS} archives`,
				);
			}
			if (kind === "7z" || kind === "rar") {
				throw new UnpackError(`${kind} archives are not supported`);
			}
			// Tar is uncompressed, so it may be as large as the logfile itself
			if (kind !== "tar") {
				const size = statSync(path).size;
				if (size > MAX_ARCHIVE_SIZE) {
					throw new UnpackError(
						`Compressed logfile uploads are limited to ${
							MAX_ARCHIVE_SIZE / 1024 / 1024
						} MB, this one is ${Math.ceil(size / 1024 / 1024)} MB`,
					);
				}
			}
			const dest = join(dir, `layer-${layers.length}`);
			layers.push(await unpackLayer(kind, path, dest));
			renameSync(dest, path);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

module.exports = {
	MAX_LOGFILE_SIZE,
	UnpackError,
	pickLogfileEntry,
	sizeLimit,
	unpackLogfile,
};
