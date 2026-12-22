#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const components = JSON.parse(read("components.json")).components;
const strings = JSON.parse(read("i18n/installer.json"));
const languages = ["zh-TW", "en"];
const begin = "# ---- generated: begin (scripts/gen-install.mjs) ----";
const end = "# ---- generated: end ----";
const usage = "Usage: node scripts/gen-install.mjs [--check]";
const { values: options } = parseArgs({ options: {
	check: { type: "boolean" },
	help: { type: "boolean", short: "h" },
} });
if (options.help) {
	console.log(`${usage}\n\nExamples:\n  node scripts/gen-install.mjs --check`);
	process.exit(0);
}
const check = options.check;
for (const [key, values] of Object.entries(strings)) {
	let expected;
	for (const lang of languages) {
		if (typeof values[lang] !== "string") throw new Error(`${key}: missing ${lang}`);
		const placeholders = [...values[lang].matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
		if (placeholders.some((n, i) => n !== i)) throw new Error(`${key}: placeholders must appear in order from {0}`);
		if (expected !== undefined && expected !== placeholders.length) throw new Error(`${key}: placeholder counts differ`);
		expected = placeholders.length;
	}
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const shellName = (s) => s.replace(/-/g, "_").toUpperCase();
const format = (s) => s.replace(/%/g, "%%").replace(/\{\d+\}/g, "%s");

function renderShell() {
	const lines = [begin, "msg() {", '\tcase "$L:$1" in'];
	for (const [key, values] of Object.entries(strings)) {
		for (const lang of languages) lines.push(`\t\t${shellQuote(`${lang}:${key}`)}) printf '%s' ${shellQuote(format(values[lang]))} ;;`);
	}
	lines.push('\t\t*) printf \'%s\' "$1" ;;', "\tesac", "}", 't() { _key=$1; shift; printf "$(msg "$_key")" "$@"; }', 'tl() { t "$@"; printf \'\\n\'; }');
	const localized = [];
	lines.push(`OPTIONAL_COMPONENTS=${shellQuote(components.filter((c) => c.optional).map((c) => c.id).join(" "))}`);
	for (const component of components) {
		const id = shellName(component.id);
		if (component.optional) lines.push(`${id}_OPTIONAL=1`);
		if (component.platforms) lines.push(`${id}_PLATFORMS=${shellQuote(component.platforms.join(" "))}`);
		for (const field of ["repo", "tag", "version", "license", "home"]) {
			if (component[field] !== undefined) lines.push(`${id}_${shellName(field)}=${shellQuote(component[field])}`);
		}
		for (const [platform, file] of Object.entries(component.files ?? {})) {
			for (const [field, value] of Object.entries(file)) lines.push(`${id}_${shellName(platform)}_${shellName(field)}=${shellQuote(value)}`);
		}
		if (typeof component.source === "string") lines.push(`${id}_SOURCE=${shellQuote(component.source)}`);
		else if (component.source) for (const [platform, source] of Object.entries(component.source)) lines.push(`${id}_SOURCE_${shellName(platform)}=${shellQuote(source)}`);
		for (const field of ["name", "note"]) if (component[field]) localized.push([`${id}_${shellName(field)}`, component[field]]);
		if (component.size?.download) {
			localized.push([`SIZE_${id}`, component.size.download], [`SIZE_${id}_DEPS`, component.size.deps]);
		} else if (component.size) localized.push([`SIZE_${id}`, component.size]);
	}
	lines.push("component_data() {", '\tcase "$L" in');
	for (const lang of languages) {
		lines.push(`\t\t${shellQuote(lang)})`);
		for (const [name, values] of localized) {
			if (typeof values[lang] !== "string") throw new Error(`${name}: missing ${lang}`);
			lines.push(`\t\t\t${name}=${shellQuote(values[lang])}`);
		}
		lines.push("\t\t\t;;");
	}
	lines.push("\tesac", "}");
	const mosh = components.find((c) => c.id === "mosh");
	if (mosh) {
		if (mosh.source.macos !== "brew" || mosh.source.linux !== "apt/dnf") throw new Error("mosh: unsupported package manager");
		lines.push(`plan_mosh() {
	without mosh && return 0
	case " $MOSH_PLATFORMS " in *" $PLATFORM "*) ;; *) return 0 ;; esac
	if [ "$PLATFORM" = macos ]; then
		if [ -n "$BREW" ]; then tl plan_mosh_brew; else tl mosh_no_brew; fi
	elif command -v apt-get >/dev/null 2>&1; then tl mosh_manual 'sudo apt-get install mosh'
	elif command -v dnf >/dev/null 2>&1; then tl mosh_manual 'sudo dnf install mosh'
	else tl mosh_no_manager
	fi
}
install_mosh() {
	without mosh && return 0
	if [ "$PLATFORM" = macos ] && [ -n "$BREW" ]; then
		say mosh_brew
		"$BREW" install mosh >/dev/null || warn mosh_failed
	else plan_mosh
	fi
}`);
	}
	lines.push(end);
	return lines.join("\n");
}

function generatedOutput(path, render) {
	const source = read(path);
	const start = source.indexOf(begin), stop = source.indexOf(end);
	if (start < 0 || stop < start || source.indexOf(begin, start + begin.length) >= 0 || source.indexOf(end, stop + end.length) >= 0) throw new Error(`${path}: missing or duplicate generated block`);
	const newline = source.includes("\r\n") ? "\r\n" : "\n";
	return source.slice(0, start) + render().replace(/\n/g, newline) + source.slice(stop + end.length);
}

const outputs = ["scripts/dev/install.sh", "scripts/dev/uninstall.sh"];
let stale = false;
for (const path of outputs) {
	const content = generatedOutput(path, renderShell);
	// 比對時將換行統一成 LF。
	if (read(path).replace(/\r\n/g, "\n") === content.replace(/\r\n/g, "\n")) continue;
	if (check) {
		console.error(`Out of date: ${path}`);
		stale = true;
	} else writeFileSync(fileURLToPath(new URL(path, root)), content);
}
if (stale) process.exitCode = 1;
