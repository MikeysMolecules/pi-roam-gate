import fs from "node:fs";
import path from "node:path";

export const VERSION = "0.1.0";
export const TOOL_CALL_CAP = 400;
export const SAMPLE_LENGTHS = [850, 7600];

const MAX_FILE_BYTES = 2_000_000;
const MAX_FILES = 20000;
const MAX_DEPTH = 40;
const SKIP_DIRS = new Set([".git", "node_modules", "_work"]);

const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json", ".md", ".txt",
  ".yml", ".yaml", ".toml", ".lock",
]);

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

let cachedLineText = null;
let cachedLineStarts = null;

function lineStartsOf(text) {
  if (text === cachedLineText && cachedLineStarts) return cachedLineStarts;
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  cachedLineText = text;
  cachedLineStarts = starts;
  return starts;
}

function lineOf(text, index) {
  const starts = lineStartsOf(text);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function add(findings, item) {
  findings.push(item);
}

function walk(rootReal, findings, skipped) {
  const files = [];
  const seenDirs = new Set();
  const stack = [{ dir: rootReal, depth: 0 }];
  seenDirs.add(rootReal);

  while (stack.length) {
    const { dir, depth } = stack.pop();
    if (depth > MAX_DEPTH) {
      skipped.push({ path: relOf(rootReal, dir), reason: "depth limit" });
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped.push({ path: relOf(rootReal, dir), reason: "unreadable directory" });
      continue;
    }
    for (const ent of entries) {
      if (files.length >= MAX_FILES) {
        skipped.push({ path: relOf(rootReal, dir), reason: "file limit" });
        return files;
      }
      const full = path.join(dir, ent.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        skipped.push({ path: relOf(rootReal, full), reason: "unreadable" });
        continue;
      }
      if (st.isSymbolicLink()) {
        let targetReal = null;
        let loop = false;
        try {
          targetReal = fs.realpathSync(full);
        } catch (err) {
          loop = err && (err.code === "ELOOP" || err.code === "ENOENT");
        }
        const outside = targetReal ? !isInside(rootReal, targetReal) : false;
        skipped.push({
          path: relOf(rootReal, full),
          reason: loop ? "symlink loop or broken symlink" : outside ? "symlink leaves the scan root" : "symlink not followed",
        });
        continue;
      }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        let real;
        try {
          real = fs.realpathSync(full);
        } catch {
          skipped.push({ path: relOf(rootReal, full), reason: "unreadable directory" });
          continue;
        }
        if (!isInside(rootReal, real)) {
          skipped.push({ path: relOf(rootReal, full), reason: "directory leaves the scan root" });
          continue;
        }
        if (seenDirs.has(real)) {
          skipped.push({ path: relOf(rootReal, full), reason: "directory already visited" });
          continue;
        }
        seenDirs.add(real);
        stack.push({ dir: real, depth: depth + 1 });
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ path: relOf(rootReal, full), reason: "not a regular file" });
        continue;
      }
      files.push({ full, rel: relOf(rootReal, full), size: st.size });
    }
  }
  return files;
}

function relOf(root, full) {
  const rel = path.relative(root, full);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

function readText(file, skipped) {
  if (file.size > MAX_FILE_BYTES) {
    skipped.push({ path: file.rel, reason: "file larger than 2000000 bytes" });
    return null;
  }
  let buf;
  try {
    buf = fs.readFileSync(file.full);
  } catch {
    skipped.push({ path: file.rel, reason: "unreadable" });
    return null;
  }
  if (looksBinary(buf)) {
    skipped.push({ path: file.rel, reason: "binary file" });
    return null;
  }
  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function stripJsonc(text) {
  let out = "";
  let i = 0;
  let inStr = false;
  let quote = "";
  while (i < text.length) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (c === quote) inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  let cleaned = "";
  inStr = false;
  quote = "";
  for (let j = 0; j < out.length; j++) {
    const c = out[j];
    if (inStr) {
      cleaned += c;
      if (c === "\\" && j + 1 < out.length) {
        cleaned += out[j + 1];
        j++;
        continue;
      }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      quote = c;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let k = j + 1;
      while (k < out.length && (out[k] === " " || out[k] === "\n" || out[k] === "\r" || out[k] === "\t")) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    cleaned += c;
  }
  return cleaned;
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    try {
      return { ok: true, value: JSON.parse(stripJsonc(text)) };
    } catch {
      return { ok: false };
    }
  }
}

function depNames(pkg) {
  const names = [];
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const block = pkg && pkg[field];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    for (const name of Object.keys(block)) names.push({ field, name });
  }
  return names;
}

function checkManifest(file, text, findings) {
  const base = path.posix.basename(file.rel);
  if (base !== "package.json" && base !== "package-lock.json" && base !== "npm-shrinkwrap.json") return null;
  const parsed = parseJson(text);
  if (!parsed.ok) {
    add(findings, {
      id: "PRG009",
      severity: "error",
      issue: null,
      path: file.rel,
      line: 1,
      message: "This JSON file could not be parsed, so compatibility checks on it were skipped.",
    });
    return null;
  }
  const pkg = parsed.value;
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return null;

  if (base === "package.json") {
    for (const dep of depNames(pkg)) {
      if (dep.name.startsWith("@mariozechner/")) {
        add(findings, {
          id: "PRG001",
          severity: "warning",
          issue: null,
          path: file.rel,
          line: lineOf(text, Math.max(0, text.indexOf(dep.name))),
          message: "This manifest still names the older @mariozechner scope. Current published Pi packages use @earendil-works. Some extension loaders still alias the older names, so this is a compatibility warning, not proof that the import always fails.",
        });
      }
    }
    const dev = pkg.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {};
    return { piRoamDev: Object.prototype.hasOwnProperty.call(dev, "@earendil-works/pi-roam"), dir: path.posix.dirname(file.rel) };
  }

  if (text.includes("@mariozechner/") && text.includes("@earendil-works/")) {
    add(findings, {
      id: "PRG007",
      severity: "warning",
      issue: null,
      path: file.rel,
      line: lineOf(text, text.indexOf("@mariozechner/")),
      message: "This lockfile names both @mariozechner and @earendil-works packages. Mixed scopes can install two copies of the same library after an upgrade.",
    });
  } else if (text.includes("@mariozechner/")) {
    add(findings, {
      id: "PRG001",
      severity: "warning",
      issue: null,
      path: file.rel,
      line: lineOf(text, text.indexOf("@mariozechner/")),
      message: "This lockfile still names the older @mariozechner scope. Current published Pi packages use @earendil-works.",
    });
  }
  return null;
}

function checkToolCallCap(file, text, findings) {
  const patterns = [
    "OriginToolCall = str({ min: 1, max: 400 })",
    "toolCall: str({ min: 1, max: 400 })",
  ];
  for (const pat of patterns) {
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(pat, from);
      if (at < 0) break;
      const samples = SAMPLE_LENGTHS.map((n) => ({ length: n, accepted: n <= TOOL_CALL_CAP }));
      add(findings, {
        id: "PRG002",
        severity: "warning",
        issue: "13543",
        path: file.rel,
        line: lineOf(text, at),
        message: "A request tool call id is capped at 400 characters here. Synthetic ids of 850 and 7600 characters, the lengths named in issue 13543, would be rejected before storage. Changing this persisted request schema can also block pending deliveries after an upgrade.",
        samples,
      });
      from = at + pat.length;
    }
  }
}

function walkJson(value, visit, depth = 0) {
  if (depth > 60 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, visit, depth + 1);
    return;
  }
  visit(value);
  for (const key of Object.keys(value)) walkJson(value[key], visit, depth + 1);
}

function checkToolCallValues(file, value, findings) {
  walkJson(value, (obj) => {
    if (typeof obj.toolCall === "string" && obj.toolCall.length > TOOL_CALL_CAP) {
      add(findings, {
        id: "PRG002",
        severity: "warning",
        issue: "13543",
        path: file.rel,
        line: 1,
        message: "A stored toolCall value is longer than 400 characters, so Pi Roam request tools can reject it with the 400 character limit from issue 13543.",
        length: obj.toolCall.length,
      });
    }
  });
}

function routeOf(entry) {
  const models = [];
  const list = Array.isArray(entry.models) ? entry.models : [];
  for (const model of list) {
    if (!model || typeof model !== "object") continue;
    const id = typeof model.id === "string" ? model.id : typeof model.model === "string" ? model.model : "";
    const baseUrl = model.baseUrl === entry.baseUrl ? undefined : model.baseUrl;
    const api = model.api === entry.api ? undefined : model.api;
    if (baseUrl === undefined && api === undefined) continue;
    const row = { model: id };
    if (baseUrl !== undefined) row.baseUrl = baseUrl;
    if (api !== undefined) row.api = api;
    models.push(row);
  }
  const route = { models };
  if (entry.baseUrl !== undefined) route.baseUrl = entry.baseUrl;
  if (entry.api !== undefined) route.api = entry.api;
  return route;
}

function ownModels(route) {
  const found = new Map();
  for (const model of route.models || []) {
    const baseUrl = model.baseUrl === route.baseUrl ? undefined : model.baseUrl;
    const api = model.api === route.api ? undefined : model.api;
    if (baseUrl !== undefined || api !== undefined) found.set(model.model, { baseUrl, api });
  }
  return found;
}

export function sameRoute(a, b) {
  const one = a || { models: [] };
  const other = b || { models: [] };
  if (one.baseUrl !== other.baseUrl || one.api !== other.api) return false;
  const own = ownModels(one);
  const theirs = ownModels(other);
  if (own.size !== theirs.size) return false;
  for (const [model, at] of own) {
    const found = theirs.get(model);
    if (found === undefined || found.baseUrl !== at.baseUrl || found.api !== at.api) return false;
  }
  return true;
}

function providerEntries(value) {
  const out = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  if (Array.isArray(value.models) || value.api !== undefined || value.baseUrl !== undefined) out.push(value);
  const bag = value.providers;
  if (bag && typeof bag === "object" && !Array.isArray(bag)) {
    for (const entry of Object.values(bag)) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) out.push(entry);
    }
  }
  return out;
}

function checkProviders(file, value, findings) {
  for (const entry of providerEntries(value)) {
    const models = Array.isArray(entry.models) ? entry.models : [];
    const changed = models.some((model) => model && typeof model === "object" && model.api !== undefined && model.api !== entry.api);
    if (!changed) continue;
    const keyFrom = typeof entry.keyFrom === "string" ? entry.keyFrom : "secret";
    if (keyFrom !== "secret") continue;
    const before = { ...entry, models: models.map((model) => {
      if (!model || typeof model !== "object") return model;
      const copy = { ...model };
      if (copy.api !== undefined && copy.api !== entry.api) delete copy.api;
      return copy;
    }) };
    const differs = !sameRoute(routeOf(before), routeOf(entry));
    if (!differs) continue;
    add(findings, {
      id: "PRG003",
      severity: "warning",
      issue: "13608",
      path: file.rel,
      line: 1,
      message: "A model sets an api that differs from the provider entry. Pi Roam can treat that as a route change and clear a saved secret sign in, which matches issue 13608. This check does not sign in anywhere.",
    });
  }
}

function mcpServers(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.mcpServers && typeof value.mcpServers === "object" && !Array.isArray(value.mcpServers)) return value.mcpServers;
  return null;
}

function checkMcp(file, value, findings) {
  const servers = mcpServers(value);
  const named = path.posix.basename(file.rel) === "mcp.json" || path.posix.basename(file.rel) === ".mcp.json";
  if (!servers && !named) return;
  if (!servers) return;
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      add(findings, {
        id: "PRG009",
        severity: "error",
        issue: null,
        path: file.rel,
        line: 1,
        message: "An mcpServers entry is not an object.",
      });
      continue;
    }
    if (raw.enabled === false) continue;
    const refused = ["headers", "oauth", "auth", "env"].filter((field) => raw[field] !== undefined);
    if (raw.clientId !== undefined || raw.callbackUrl !== undefined) refused.push("oauth client");
    if (refused.length) {
      add(findings, {
        id: "PRG005",
        severity: "warning",
        issue: "13485",
        path: file.rel,
        line: 1,
        message: "A Roam mcp.json server entry sets headers, OAuth settings, or environment variables. Pi Roam refuses those fields, which matches issue 13485. The refused field names are " + refused.join(", ") + ". Values are not printed.",
        server: name,
      });
    }
    const protocol = raw.protocol;
    if (protocol === undefined || protocol === "auto") {
      add(findings, {
        id: "PRG004",
        severity: "info",
        issue: "10416",
        path: file.rel,
        line: 1,
        message: "This MCP server leaves protocol on auto or unset. Pi MCP 1.12.0 still prefers initialize and protocol 2025-11-25 in auto mode. Stateless protocol 2026-07-28 exists, and a server that answers both stays on 2025-11-25 unless protocol is set to 2026-07-28. Issue 10416 is not the same as missing stateless support.",
        server: name,
      });
    } else if (protocol === "2026-07-28") {
      add(findings, {
        id: "PRG004",
        severity: "info",
        issue: "10416",
        path: file.rel,
        line: 1,
        message: "This MCP server asks for stateless protocol 2026-07-28, which Pi MCP 1.12.0 source supports.",
        server: name,
      });
    } else if (typeof protocol === "string") {
      add(findings, {
        id: "PRG004",
        severity: "warning",
        issue: "10416",
        path: file.rel,
        line: 1,
        message: "This MCP server sets a protocol value that Pi MCP does not accept. Accepted values are auto and 2026-07-28.",
        server: name,
      });
    }
  }
}

function checkProviderSource(file, text, findings, seen) {
  if (seen.provider) return;
  const marker = "const api = model.api === entry.api ? undefined : model.api;";
  const at = text.indexOf(marker);
  if (at < 0) return;
  if (!text.includes("export function routeOf") || !text.includes("export function sameRoute")) return;
  seen.provider = true;
  add(findings, {
    id: "PRG003",
    severity: "warning",
    issue: "13608",
    path: file.rel,
    line: lineOf(text, at),
    message: "routeOf still treats a model api as its own route when it differs from the provider entry api. If the provider entry has no explicit api, a copied model that writes api can look like a route change, and the store can clear a saved secret. This matches issue 13608. This check does not sign in anywhere.",
  });
}

function checkProtocolSource(file, text, findings, seen) {
  if (seen.protocol) return;
  if (text.includes('LATEST_PROTOCOL_VERSION = "2025-11-25"') && text.includes('STATELESS_PROTOCOL_VERSION = "2026-07-28"')) {
    seen.protocol = true;
    add(findings, {
      id: "PRG004",
      severity: "info",
      issue: "10416",
      path: file.rel,
      line: lineOf(text, text.indexOf("LATEST_PROTOCOL_VERSION")),
      message: "Source still sets the latest handshake protocol to 2025-11-25 and also defines stateless protocol 2026-07-28. Auto mode sends initialize first. Stateless support is present, so this is not a claim that issue 10416 is unimplemented. Form elicitation issue 10274 was closed as not planned.",
    });
  }
}

function importSpecs(text) {
  const specs = [];
  const re = /(?:from|import)\s*(?:\(\s*)?["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text))) specs.push({ spec: m[1], index: m.index });
  return specs;
}

function checkLegacyImports(file, text, findings) {
  const ext = path.posix.extname(file.rel);
  if (![".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"].includes(ext)) return;
  for (const item of importSpecs(text)) {
    if (item.spec === "@mariozechner" || item.spec.startsWith("@mariozechner/")) {
      add(findings, {
        id: "PRG001",
        severity: "warning",
        issue: null,
        path: file.rel,
        line: lineOf(text, item.index),
        message: "This import uses the older @mariozechner scope. Current published Pi packages use @earendil-works. The extension loader still aliases several older names, so this is a compatibility warning.",
      });
    }
  }
}

function nearestPackage(fileRel, packages) {
  let best = null;
  for (const pkg of packages) {
    const dir = pkg.dir === "." ? "" : pkg.dir;
    if (dir === "") {
      if (!best) best = pkg;
      continue;
    }
    if (fileRel === dir || fileRel.startsWith(dir + "/")) {
      if (!best || dir.length > (best.dir === "." ? 0 : best.dir.length)) best = pkg;
    }
  }
  return best;
}

function checkPluginTests(filesText, packages, findings) {
  for (const file of filesText) {
    const ext = path.posix.extname(file.rel);
    if (![".ts", ".tsx", ".js", ".mjs", ".cjs"].includes(ext)) continue;
    const inTest = file.rel.includes("/test/") || file.rel.startsWith("test/") || /\.test\.[cm]?[jt]sx?$/.test(file.rel);
    if (!inTest) continue;
    const pkg = nearestPackage(file.rel, packages);
    if (!pkg || !pkg.piRoamDev) continue;
    const pkgRoot = pkg.dir === "." ? "" : pkg.dir;
    for (const item of importSpecs(file.text)) {
      if (!item.spec.startsWith(".")) continue;
      const fromDir = path.posix.dirname(file.rel);
      const resolved = path.posix.normalize(path.posix.join(fromDir, item.spec));
      const outside = pkgRoot === "" ? resolved.startsWith("../") || resolved === ".." : !(resolved === pkgRoot || resolved.startsWith(pkgRoot + "/"));
      if (!outside) continue;
      add(findings, {
        id: "PRG006",
        severity: "warning",
        issue: "13690",
        path: file.rel,
        line: lineOf(file.text, item.index),
        message: "A plugin test imports a file outside the plugin root while @earendil-works/pi-roam is a devDependency. Pi Roam 1.12.0 can refuse built in contracts as outside the plugin root. Issue 13690 was closed as not planned, and the plugin itself may still load.",
      });
    }
  }
}

export function scanPath(inputPath, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const started = nowMs();
  const findings = [];
  const skipped = [];
  if (!inputPath || typeof inputPath !== "string") {
    return failResult(started, "A path is required.");
  }
  if (inputPath.includes("\0")) {
    return failResult(started, "The path is not valid.");
  }
  const resolved = path.resolve(inputPath);
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return failResult(started, "The path does not exist or cannot be read.");
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(resolved);
  } catch {
    return failResult(started, "The path is a symlink loop or cannot be resolved.");
  }
  let rootStat;
  try {
    rootStat = fs.statSync(rootReal);
  } catch {
    return failResult(started, "The path cannot be read.");
  }

  let files = [];
  if (rootStat.isFile()) {
    try {
      fs.accessSync(rootReal, fs.constants.R_OK);
      fs.closeSync(fs.openSync(rootReal, "r"));
    } catch {
      return failResult(started, "The path cannot be read.");
    }
    files = [{ full: rootReal, rel: path.basename(rootReal), size: rootStat.size }];
  } else if (rootStat.isDirectory()) {
    try {
      fs.accessSync(rootReal, fs.constants.R_OK | fs.constants.X_OK);
      fs.readdirSync(rootReal);
    } catch {
      return failResult(started, "The path cannot be read.");
    }
    files = walk(rootReal, findings, skipped);
  } else {
    return failResult(started, "The path is not a file or directory.");
  }

  const packages = [];
  const filesText = [];
  const seen = { protocol: false, provider: false };

  for (const file of files) {
    const ext = path.posix.extname(file.rel).toLowerCase();
    const base = path.posix.basename(file.rel);
    const interesting = TEXT_EXT.has(ext) || base === "package.json" || base === "mcp.json" || base === ".mcp.json" || base === "package-lock.json";
    if (!interesting && file.size > 0) {
      // Still peek for binary skip only when extension is unknown and small? Skip unknown extensions.
      continue;
    }
    const text = readText(file, skipped);
    if (text === null) continue;
    filesText.push({ ...file, text });

    const pkgInfo = checkManifest(file, text, findings);
    if (pkgInfo) packages.push(pkgInfo);

    checkToolCallCap(file, text, findings);
    checkProtocolSource(file, text, findings, seen);
    checkProviderSource(file, text, findings, seen);
    checkLegacyImports(file, text, findings);

    if (ext === ".json" || base === "mcp.json" || base === ".mcp.json") {
      if (base === "package.json" || base === "package-lock.json" || base === "npm-shrinkwrap.json") {
        const parsed = parseJson(text);
        if (parsed.ok) {
          checkToolCallValues(file, parsed.value, findings);
          checkProviders(file, parsed.value, findings);
          checkMcp(file, parsed.value, findings);
        }
      } else {
        const parsed = parseJson(text);
        if (!parsed.ok) {
          add(findings, {
            id: "PRG009",
            severity: "error",
            issue: null,
            path: file.rel,
            line: 1,
            message: "This JSON file could not be parsed, so compatibility checks on it were skipped.",
          });
        } else {
          checkToolCallValues(file, parsed.value, findings);
          checkProviders(file, parsed.value, findings);
          checkMcp(file, parsed.value, findings);
        }
      }
    }
  }

  checkPluginTests(filesText, packages, findings);

  findings.sort((a, b) => (a.path + a.id + String(a.line)).localeCompare(b.path + b.id + String(b.line)));

  const summary = { error: 0, warning: 0, info: 0 };
  for (const f of findings) summary[f.severity] = (summary[f.severity] || 0) + 1;
  const failOn = opts.failOn || "warning";
  const rank = { info: 1, warning: 2, error: 3 };
  const threshold = Object.hasOwn(rank, failOn) ? rank[failOn] : 2;
  const failing = findings.some((f) => (rank[f.severity] || 0) >= threshold);
  const elapsed = nowMs() - started;
  return {
    ok: true,
    tool: "pi-roam-gate",
    version: VERSION,
    root: rootReal,
    elapsed_ms: elapsed,
    files_scanned: filesText.length,
    files_seen: files.length,
    skipped,
    findings,
    summary,
    complete: scanComplete(skipped),
    exit_code: failing ? 1 : 0,
  };
}

function scanComplete(skipped) {
  return !skipped.some((item) => {
    const reason = item && item.reason ? item.reason : "";
    return reason === "depth limit" || reason === "file limit" || reason === "unreadable" || reason === "unreadable directory";
  });
}

function failResult(started, message) {
  return {
    ok: false,
    tool: "pi-roam-gate",
    version: VERSION,
    error: message,
    elapsed_ms: nowMs() - started,
    findings: [],
    skipped: [],
    summary: { error: 0, warning: 0, info: 0 },
    complete: false,
    exit_code: 2,
  };
}

function escapeHuman(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, (ch) => {
    const code = ch.charCodeAt(0).toString(16).padStart(2, "0");
    return "\\x" + code;
  });
}

export function formatHuman(report) {
  const lines = [];
  lines.push("pi-roam-gate " + report.version);
  if (!report.ok) {
    lines.push("error: " + report.error);
    lines.push("elapsed_ms: " + report.elapsed_ms);
    return lines.join("\n") + "\n";
  }
  lines.push("root: " + escapeHuman(report.root));
  lines.push("files_scanned: " + report.files_scanned);
  lines.push("findings: " + report.findings.length);
  lines.push("errors: " + report.summary.error + " warnings: " + report.summary.warning + " notes: " + report.summary.info);
  for (const f of report.findings) {
    const issue = f.issue ? " #" + f.issue : "";
    lines.push("[" + f.severity + "] " + f.id + issue + " " + escapeHuman(f.path) + ":" + f.line + " " + f.message);
  }
  if (report.skipped.length) {
    lines.push("skipped: " + report.skipped.length);
    for (const s of report.skipped.slice(0, 50)) lines.push("  " + escapeHuman(s.path) + " " + s.reason);
  }
  lines.push("elapsed_ms: " + report.elapsed_ms);
  return lines.join("\n") + "\n";
}
