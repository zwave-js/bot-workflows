const {
	closeSync,
	createReadStream,
	createWriteStream,
	mkdtempSync,
	openSync,
	readSync,
	rmSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const {
	MAX_LOGFILE_SIZE,
	UnpackError,
	sizeLimit,
	unpackLogfile,
} = require("./unpackLogfile.cjs");

const markdownLinkRegex = /\[.*\]\((http.*?)\)/;
const codeBlockRegex = /`{3,4}(.*?)`{3,4}/s;

// The classifier only looks at line patterns, so the tail is enough
const LOGFILE_TAIL_LINES = 250;

/**
 * Extract logfile section from discussion body
 * @param {string} body - Discussion body
 * @returns {string} - Logfile section content
 */
function extractLogfileSection(body) {
	const logfileSectionHeader = "### Upload Logfile";

	if (!body.includes(logfileSectionHeader)) {
		throw new Error("No logfile section found in discussion");
	}

	return body.slice(
		body.indexOf(logfileSectionHeader) + logfileSectionHeader.length,
	);
}

/**
 * Extract and validate URL from logfile section
 * @param {string} logfileSection - Logfile section content
 * @returns {string} - Valid logfile URL
 */
function extractLogfileUrl(logfileSection) {
	const linkMatch = markdownLinkRegex.exec(logfileSection);
	if (!linkMatch || !linkMatch[1]) {
		throw new Error("No valid logfile URL found in discussion");
	}

	const url = linkMatch[1].trim();

	// Validate URL format
	try {
		return new URL(url).toString();
	} catch (error) {
		throw new Error(`Invalid URL format: ${url}`);
	}
}

/**
 * Returns the link or code block that provides the logfile in a post body, so
 * two revisions of a post can be compared without downloading anything
 * @param {string | undefined} body
 * @param {string} sectionHeader
 * @returns {string | undefined}
 */
function logfileReference(body, sectionHeader) {
	if (!body?.includes(sectionHeader)) return;
	const section = body.slice(
		body.indexOf(sectionHeader) + sectionHeader.length,
	);
	return markdownLinkRegex.exec(section)?.[1]?.trim()
		?? codeBlockRegex.exec(section)?.[1]?.trim();
}

/**
 * Collects the trailing lines of a text stream, holding on to no more than
 * those lines
 * @param {number} maxLines
 */
function createTailCollector(maxLines) {
	const decoder = new TextDecoder();
	/** @type {string[]} */
	let lines = [];
	let partial = "";

	/** @param {string} text */
	function add(text) {
		const split = text.split("\n");
		partial = split.pop() ?? "";
		for (const line of split) lines.push(line);
		if (lines.length > maxLines) lines = lines.slice(-maxLines);
	}

	return {
		/** @param {Uint8Array} chunk */
		push(chunk) {
			add(partial + decoder.decode(chunk, { stream: true }));
		},
		end() {
			add(partial + decoder.decode());
			if (partial) lines.push(partial);
			return lines.slice(-maxLines).join("\n");
		},
	};
}

/**
 * Decodes the head of an upload that could not be unpacked, so the
 * classifier sees the magic bytes and reports a binary file
 * @param {string} path
 */
function binarySample(path) {
	const data = new Uint8Array(8192);
	const fd = openSync(path, "r");
	try {
		const length = readSync(fd, data);
		return new TextDecoder().decode(data.subarray(0, length));
	} finally {
		closeSync(fd);
	}
}

/**
 * Reads the trailing lines of a logfile response, unpacking archives and
 * compressed uploads first. Uploads are allowed to be gigabytes large, so
 * they are buffered on disk and only the tail is held in memory.
 * @param {Response} resp
 * @returns {Promise<string>}
 */
async function readLogfileTail(resp) {
	if (!resp.body) return "";

	const dir = mkdtempSync(join(tmpdir(), "zwave-logfile-"));
	try {
		const path = join(dir, "logfile");
		await pipeline(
			Readable.fromWeb(/** @type {any} */ (resp.body)),
			sizeLimit(MAX_LOGFILE_SIZE),
			createWriteStream(path),
		);

		try {
			const layers = await unpackLogfile(path);
			if (layers.length > 0) {
				console.log(`Unpacked the logfile: ${layers.join(" > ")}`);
			}
		} catch (e) {
			if (!(e instanceof UnpackError)) throw e;
			console.error("Failed to unpack logfile:", e.message);
			return binarySample(path);
		}

		const tail = createTailCollector(LOGFILE_TAIL_LINES);
		for await (const chunk of createReadStream(path)) tail.push(chunk);
		return tail.end();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Extract logfile content from logfile section (URL or code block)
 * @param {string} logfileSection - Logfile section content
 * @returns {Promise<string|null>} - Logfile content or error codes
 */
async function extractLogfileContent(logfileSection) {
	const link = markdownLinkRegex.exec(logfileSection)?.[1]?.trim();
	const codeBlockContent = codeBlockRegex.exec(logfileSection)?.[1]?.trim();

	if (link) {
		try {
			const resp = await fetch(link);
			if (!resp.ok) {
				console.error(
					`Failed to fetch logfile from ${link}:`,
					resp.statusText,
				);
				return "ERROR_FETCH";
			}
			return await readLogfileTail(resp);
		} catch (e) {
			console.error(`Failed to fetch logfile from ${link}:`, e);
			return "ERROR_FETCH";
		}
	} else if (codeBlockContent) {
		if (codeBlockContent.split("\n").length > 20) {
			// This code block is too long and should be a logfile instead
			return "ERROR_CODE_BLOCK_TOO_LONG";
		}
		return codeBlockContent;
	}

	return null;
}

module.exports = {
	logfileReference,
	extractLogfileSection,
	extractLogfileUrl,
	extractLogfileContent,
	readLogfileTail,
};
