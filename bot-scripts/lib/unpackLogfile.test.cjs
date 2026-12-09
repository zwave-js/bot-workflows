// @ts-check

import { gzipSync, zipSync } from "fflate";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	pickLogfileEntry,
	UnpackError,
	unpackLogfile,
} from "./unpackLogfile.cjs";

describe("unpackLogfile", () => {
	const encoder = new TextEncoder();
	const logContent =
		"2025-06-13 13:20:33.397 CNTRLR   Querying configured RF region...";

	/** @type {string} */
	let dir;
	/** @type {string} */
	let path;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "unpack-logfile-test-"));
		path = join(dir, "upload");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Builds a tar archive of `files` with GNU tar
	 * @param {Record<string, string | Uint8Array>} files
	 * @param {string[]} [flags] - Extra flags like --gzip
	 */
	function tar(files, flags = []) {
		const src = join(dir, "src");
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(join(src, name, ".."), { recursive: true });
			writeFileSync(join(src, name), content);
		}
		const archive = join(dir, "archive.tar");
		execFileSync("tar", [
			"-cf",
			archive,
			...flags,
			"-C",
			src,
			...Object.keys(files),
		]);
		rmSync(src, { recursive: true });
		return readFileSync(archive);
	}

	/**
	 * Updates the checksum of the first tar header after editing it
	 * @param {Buffer} archive
	 */
	function setTarChecksum(archive) {
		archive.fill(0x20, 148, 156);
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += archive[i];
		archive.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	}

	/**
	 * @param {"bzip2" | "xz" | "zstd"} tool
	 * @param {Uint8Array} data
	 */
	function compress(tool, data) {
		return execFileSync(tool, ["-c"], { input: data });
	}

	it("leaves plain logfiles alone", async () => {
		writeFileSync(path, logContent);
		expect(await unpackLogfile(path)).toEqual([]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("unpacks a zip", async () => {
		writeFileSync(
			path,
			zipSync({ "zwavejs_current.log": encoder.encode(logContent) }),
		);
		expect(await unpackLogfile(path)).toEqual(["zip: zwavejs_current.log"]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("unpacks uncompressed zip entries", async () => {
		writeFileSync(
			path,
			zipSync({ "driver.log": [encoder.encode(logContent), { level: 0 }] }),
		);
		await unpackLogfile(path);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("unpacks zips made by Info-ZIP", async () => {
		const src = join(dir, "zwavejs_current.log");
		writeFileSync(src, logContent.repeat(100));
		execFileSync("zip", ["-q", "-j", path + ".zip", src]);
		rmSync(src);
		writeFileSync(path, readFileSync(path + ".zip"));
		await unpackLogfile(path);
		expect(readFileSync(path, "utf8")).toBe(logContent.repeat(100));
	});

	it.each(
		/** @type {const} */ (["bzip2", "xz", "zstd"]),
	)("decompresses %s", async (tool) => {
		writeFileSync(path, compress(tool, encoder.encode(logContent)));
		expect(await unpackLogfile(path)).toEqual([tool]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("decompresses gzip", async () => {
		writeFileSync(path, gzipSync(encoder.encode(logContent)));
		expect(await unpackLogfile(path)).toEqual(["gzip"]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("unpacks a tar", async () => {
		writeFileSync(path, tar({ "logs/zwavejs_current.log": logContent }));
		expect(await unpackLogfile(path)).toEqual([
			"tar: logs/zwavejs_current.log",
		]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it.each([
		["gzip", "--gzip"],
		["xz", "--xz"],
		["bzip2", "--bzip2"],
		["zstd", "--zstd"],
	])("unpacks a tar compressed with %s", async (kind, flag) => {
		writeFileSync(path, tar({ "zwavejs_current.log": logContent }, [flag]));
		expect(await unpackLogfile(path)).toEqual([
			kind,
			"tar: zwavejs_current.log",
		]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("reads long names from GNU and PAX tar headers", async () => {
		const name = `${"d".repeat(120)}/zwavejs_current.log`;
		for (const format of ["gnu", "posix"]) {
			writeFileSync(path, tar({ [name]: logContent }, [`--format=${format}`]));
			expect(await unpackLogfile(path)).toEqual([`tar: ${name}`]);
			expect(readFileSync(path, "utf8")).toBe(logContent);
		}
	});

	it("unpacks a gzipped logfile inside a zip", async () => {
		writeFileSync(
			path,
			zipSync({
				"zwavejs_2025-08-26.log.gz": gzipSync(encoder.encode(logContent)),
			}),
		);
		expect(await unpackLogfile(path)).toEqual([
			"zip: zwavejs_2025-08-26.log.gz",
			"gzip",
		]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("handles empty logfiles", async () => {
		writeFileSync(path, tar({ "empty.log": "" }));
		await unpackLogfile(path);
		expect(readFileSync(path, "utf8")).toBe("");
	});

	it("does not create files named after archive members", async () => {
		writeFileSync(
			path,
			zipSync({
				"../escape.log": encoder.encode(logContent),
				"a:b.log": encoder.encode("x"),
			}),
		);
		await unpackLogfile(path);
		expect(readdirSync(dir)).toEqual(["upload"]);
		expect(readdirSync(join(dir, ".."))).not.toContain("escape.log");
	});

	it("rejects password-protected zips", async () => {
		const src = join(dir, "driver.log");
		writeFileSync(src, logContent);
		execFileSync("zip", ["-q", "-j", "-P", "secret", path + ".zip", src]);
		writeFileSync(path, readFileSync(path + ".zip"));
		rmSync(path + ".zip");
		rmSync(src);
		await expect(unpackLogfile(path)).rejects.toThrow("password-protected");
	});

	it("rejects corrupted archives", async () => {
		writeFileSync(path, new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
		await expect(unpackLogfile(path)).rejects.toBeInstanceOf(UnpackError);

		writeFileSync(path, gzipSync(encoder.encode(logContent)).subarray(0, 20));
		await expect(unpackLogfile(path)).rejects.toBeInstanceOf(UnpackError);

		const xz = compress("xz", encoder.encode(logContent));
		writeFileSync(path, xz.subarray(0, 20));
		await expect(unpackLogfile(path)).rejects.toBeInstanceOf(UnpackError);
	});

	it("rejects tar entries with a negative size", async () => {
		const archive = tar({ "driver.log": logContent });
		archive.write("-000001\0", 124, "latin1");
		setTarChecksum(archive);
		writeFileSync(path, archive);
		await expect(unpackLogfile(path)).rejects.toBeInstanceOf(UnpackError);
	});

	it("removes line breaks from member names in the description", async () => {
		writeFileSync(
			path,
			zipSync({ "a\n::error::b.log": encoder.encode(logContent) }),
		);
		expect(await unpackLogfile(path)).toEqual(["zip: a?::error::b.log"]);
	});

	it("unpacks ZIP64 archives", async () => {
		const src = join(dir, "driver.log");
		writeFileSync(src, logContent);
		// -fz sets the ZIP64 markers even for small archives
		execFileSync("zip", ["-q", "-j", "-fz", path + ".zip", src]);
		writeFileSync(path, readFileSync(path + ".zip"));
		rmSync(path + ".zip");
		rmSync(src);
		expect(await unpackLogfile(path)).toEqual(["zip: driver.log"]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("skips symlinks in zips", async () => {
		const src = join(dir, "src");
		mkdirSync(src);
		writeFileSync(join(src, "zwavejs_2025.log"), logContent);
		symlinkSync("zwavejs_2025.log", join(src, "zwavejs_current.log"));
		execFileSync(
			"zip",
			["-q", "-y", path + ".zip", "zwavejs_2025.log", "zwavejs_current.log"],
			{ cwd: src },
		);
		writeFileSync(path, readFileSync(path + ".zip"));
		rmSync(path + ".zip");
		rmSync(src, { recursive: true });
		expect(await unpackLogfile(path)).toEqual(["zip: zwavejs_2025.log"]);
		expect(readFileSync(path, "utf8")).toBe(logContent);
	});

	it("finds the end of central directory before a comment", async () => {
		const zip = zipSync({ "driver.log": encoder.encode(logContent) });
		const comment = Buffer.from("PK\x05\x06", "latin1");
		const data = Buffer.concat([zip, comment]);
		data.writeUInt16LE(comment.length, zip.length - 2);
		writeFileSync(path, data);
		expect(await unpackLogfile(path)).toEqual(["zip: driver.log"]);
	});

	it("rejects zip entries with a wrong checksum", async () => {
		const zip = Buffer.from(
			zipSync({ "driver.log": [encoder.encode(logContent), { level: 0 }] }),
		);
		zip[zip.indexOf(logContent)] ^= 1;
		writeFileSync(path, zip);
		await expect(unpackLogfile(path)).rejects.toThrow("checksum mismatch");
	});

	it("rejects tar headers with a wrong checksum", async () => {
		const archive = tar({ "driver.log": logContent });
		archive[0] ^= 1;
		writeFileSync(path, archive);
		await expect(unpackLogfile(path)).rejects.toThrow("corrupted");
	});

	it("rejects tar archives with too many entries", async () => {
		const header = tar({ "a.log": "" }).subarray(0, 512);
		const archive = Buffer.alloc(512 * 65537);
		for (let i = 0; i < 65536; i++) header.copy(archive, i * 512);
		writeFileSync(path, archive);
		await expect(unpackLogfile(path)).rejects.toThrow("too many entries");
	});

	it("rejects empty archives", async () => {
		writeFileSync(path, zipSync({}));
		await expect(unpackLogfile(path)).rejects.toThrow("contains no files");
	});

	it("rejects 7z archives", async () => {
		writeFileSync(
			path,
			new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]),
		);
		await expect(unpackLogfile(path)).rejects.toThrow("not supported");
	});

	it("stops after five nested layers", async () => {
		let data = encoder.encode(logContent);
		for (let i = 0; i < 6; i++) data = gzipSync(data);
		writeFileSync(path, data);
		await expect(unpackLogfile(path)).rejects.toThrow("more than 5");
	});
});

describe("pickLogfileEntry", () => {
	/**
	 * @param {Record<string, number>} sizes
	 */
	function pick(sizes) {
		return pickLogfileEntry(
			Object.entries(sizes).map(([name, size]) => ({ name, size })),
		)?.name;
	}

	it("prefers the full log over a filtered excerpt", () => {
		expect(
			pick({
				"zwavejs-driver-20261208-1943-all.log": 168447,
				"zwavejs-driver-20261208-1943-node009.log": 5486,
			}),
		).toBe("zwavejs-driver-20261208-1943-all.log");
	});

	it("prefers the driver log over other bundled logs", () => {
		expect(pick({ "z-ui_2025.log": 1000, "zwavejs_2025.log": 10 })).toBe(
			"zwavejs_2025.log",
		);
	});

	it("prefers the active driver log over rotated ones", () => {
		expect(
			pick({
				"logs/zwavejs_2025-08-26.log": 1000,
				"logs/zwavejs_current.log": 10,
			}),
		).toBe("logs/zwavejs_current.log");
	});

	it("prefers a compressed active log over rotated ones", () => {
		expect(
			pick({
				"zwavejs_2025-08-26.log.gz": 1000,
				"zwavejs_current.log.gz": 10,
			}),
		).toBe("zwavejs_current.log.gz");
	});

	it("counts compressed and numbered logs as logfiles", () => {
		expect(pick({ "readme.md": 1000, "zwavejs.log.1.gz": 10 })).toBe(
			"zwavejs.log.1.gz",
		);
	});

	it("ignores macOS resource-fork entries", () => {
		expect(
			pick({
				"__MACOSX/._driver.log": 1000,
				"._driver.log": 1000,
				"driver.log": 10,
			}),
		).toBe("driver.log");
	});

	it("falls back to the largest file without a log extension", () => {
		expect(pick({ "notes": 10, "logs.tar.gz": 1000 })).toBe("logs.tar.gz");
	});
});
