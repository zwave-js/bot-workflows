// @ts-check

const { unpackLogfile } = require("../lib/unpackLogfile.cjs");

/**
 * Replaces a downloaded logfile archive with the plain logfile it contains, so
 * the analysis agent never unpacks it itself. Archive members are commonly
 * named with timestamps containing colons, which the run's artifact upload
 * rejects and thereby fails the whole workflow.
 */
async function main() {
	const path = process.env.LOGFILE_PATH;
	if (!path) throw new Error("LOGFILE_PATH is not set");

	const layers = await unpackLogfile(path);
	if (layers.length > 0) {
		console.log(`Unpacked the logfile: ${layers.join(" > ")}`);
	}
}

if (require.main === module) {
	main().catch((e) => {
		console.error(e.message);
		process.exitCode = 1;
	});
}

module.exports = main;
