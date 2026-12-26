#!/usr/bin/env node
import { scanPath, formatHuman, VERSION } from "../src/scan.mjs";

function usage() {
  return [
    "pi-roam-gate " + VERSION,
    "Usage: pi-roam-gate [path] [--json] [--fail-on error|warning|info]",
    "Exit codes: 0 pass, 1 findings, 2 usage or unreadable path.",
    "",
  ].join("\n");
}

const args = process.argv.slice(2);
let json = false;
let failOn = "warning";
let target = null;
let help = false;
let version = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--json") json = true;
  else if (arg === "--help" || arg === "-h") help = true;
  else if (arg === "--version" || arg === "-v") version = true;
  else if (arg === "--fail-on") {
    const value = args[++i];
    if (!["error", "warning", "info"].includes(value)) {
      process.stderr.write("pi-roam-gate: --fail-on must be error, warning, or info\n");
      process.exit(2);
    }
    failOn = value;
  } else if (arg.startsWith("-")) {
    process.stderr.write("pi-roam-gate: unknown option\n");
    process.exit(2);
  } else if (target === null) target = arg;
  else {
    process.stderr.write("pi-roam-gate: only one path is accepted\n");
    process.exit(2);
  }
}

if (help) {
  process.stdout.write(usage());
  process.exit(0);
}
if (version) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}
if (target === null) target = ".";

const report = scanPath(target, { failOn });
if (json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
else process.stdout.write(formatHuman(report));
process.exit(report.exit_code);
