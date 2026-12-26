# pi-roam-gate

Pi Roam can reject a request, drop a saved sign in, or refuse a tool server setting, and the failure often shows up only after an upgrade or a config change. You or your AI coding bot can run this checker on a local folder, and it reports those compatibility traps without contacting any server.

## Give This to Your AI Coding Bot

```
Run pi-roam-gate on this project folder. Read the report. Do not change files unless I ask. Tell me each finding, the public issue it matches, and whether it is a warning or a note.
```

## What it checks

This is a small MIT command line tool and a library with no package dependencies. It reads local files only.

* Request tool call ids capped at 400 characters, from public issue 13543. It also checks stored toolCall values, and it records synthetic ids of 850 and 7600 characters as rejected by that cap.
* Provider model variants that set an api different from the provider entry, from public issue 13608. That shape can look like a route change and clear a saved secret sign in.
* MCP protocol notes from public issue 10416. Pi MCP 1.12.0 source still prefers protocol revision November 25, 2025 in auto mode, and stateless protocol revision July 28, 2026 is present. The report does not claim that stateless support is missing.
* Roam mcp.json entries that set headers, OAuth settings, or environment variables, from public issue 13485.
* Plugin tests that import a file outside the plugin root while @earendil-works/pi-roam is a devDependency, from public issue 13690.
* Manifests, lockfiles, and imports that still use the older @mariozechner scope.

## Run it

```
node bin/pi-roam-gate.mjs /path/to/project
node bin/pi-roam-gate.mjs /path/to/project --json
node bin/pi-roam-gate.mjs /path/to/project --fail-on info
```

Exit code 0 means no warning or error at the chosen level. Exit code 1 means findings. Exit code 2 means the path or the options could not be used. Notes do not fail the default run. The report prints elapsed runtime in milliseconds.

The checker does not follow symlinks, skips files larger than 2000000 bytes, skips binary files, and does not print secret values from config files.

## License

MIT. See LICENSE.
