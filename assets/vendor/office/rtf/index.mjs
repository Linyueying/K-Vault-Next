//#region src/index.ts
/**
* rtf-to-text — strip RTF to clean plaintext.
*
* A single zero-dependency function. Given an RTF string it returns readable
* plaintext; given anything that is not RTF it returns the input unchanged, so
* it is safe to run over a mixed pile of `.rtf` and `.txt` without sniffing first.
*
* Handles:
* - RTF group skipping (fonttbl, colortbl, stylesheet, info, pict, …) plus any
*   \* ignorable destination (e.g. \*\generator, \*\themedata)
* - Unicode escapes (\uN?), including negative (16-bit-wrapped) values
* - Paragraph / line / tab breaks (\par, \line, \tab)
* - Escaped literals (\{, \}, \\) and common punctuation (smart quotes, bullet, dashes)
* - Plain-text passthrough (non-RTF input returned as-is)
*/
function stripRtf(input) {
	if (!input.trimStart().startsWith("{\\rtf")) return input;
	let output = "";
	let i = 0;
	let depth = 0;
	let skipDepth = -1;
	const SKIP_GROUPS = /^\\(?:fonttbl|colortbl|stylesheet|info|pict|fldinst|object|datafield)\b/;
	while (i < input.length) {
		const ch = input[i];
		if (ch === "{") {
			depth++;
			if (skipDepth < 0) {
				const ahead = input.slice(i + 1, i + 30);
				if (SKIP_GROUPS.test(ahead) || /^\\\*/.test(ahead)) skipDepth = depth;
			}
			i++;
			continue;
		}
		if (ch === "}") {
			if (skipDepth >= 0 && depth <= skipDepth) skipDepth = -1;
			depth--;
			i++;
			continue;
		}
		if (skipDepth >= 0) {
			i++;
			continue;
		}
		if (ch === "\\") {
			i++;
			if (i >= input.length) break;
			const next = input[i];
			if (next === "{" || next === "}" || next === "\\") {
				output += next;
				i++;
				continue;
			}
			if (next === "u" && i + 1 < input.length && /[-\d]/.test(input[i + 1])) {
				i++;
				let numStr = "";
				if (input[i] === "-") {
					numStr += "-";
					i++;
				}
				while (i < input.length && /\d/.test(input[i])) {
					numStr += input[i];
					i++;
				}
				const codePoint = parseInt(numStr, 10);
				const charCode = codePoint < 0 ? codePoint + 65536 : codePoint;
				output += String.fromCharCode(charCode);
				if (i < input.length && input[i] !== "\\" && input[i] !== "{" && input[i] !== "}") i++;
				continue;
			}
			let word = "";
			while (i < input.length && /[a-zA-Z]/.test(input[i])) {
				word += input[i];
				i++;
			}
			if (i < input.length && /[-\d]/.test(input[i])) {
				if (input[i] === "-") i++;
				while (i < input.length && /\d/.test(input[i])) i++;
			}
			if (i < input.length && input[i] === " ") i++;
			if (word === "par" || word === "pard") output += "\n";
			else if (word === "line") output += "\n";
			else if (word === "tab") output += "	";
			else if (word === "lquote" || word === "rquote") output += "'";
			else if (word === "ldblquote" || word === "rdblquote") output += "\"";
			else if (word === "bullet") output += "•";
			else if (word === "endash") output += "–";
			else if (word === "emdash") output += "—";
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			i++;
			continue;
		}
		output += ch;
		i++;
	}
	return output.replace(/\n{3,}/g, "\n\n").trim();
}
//#endregion
export { stripRtf };
