// The image scan after a docker-ghcr push (step id `imagescan`): what it
// reports, and that it never fails the deploy. Trivy is a stub here
// (TRIVY_BIN) that writes a fixed result to --output, so no network is needed.
import assert from "node:assert/strict"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { runStep, scratch } from "./helpers.mjs"

const REF = "ghcr.io/owner/app@sha256:abc"

function vuln(Severity, VulnerabilityID, PkgName, FixedVersion = "1.0.1") {
  return { Severity, VulnerabilityID, PkgName, InstalledVersion: "1.0.0", FixedVersion }
}

/** A stub trivy that writes `results` to the --output file and exits `code`. */
function setup({ results = [], code = 0 } = {}) {
  const dir = scratch("imagescan-")
  const json = join(dir, "result.json")
  writeFileSync(json, JSON.stringify({ Results: results }))
  const args = join(dir, "args")
  const stub = join(dir, "trivy-stub")
  writeFileSync(
    stub,
    `#!/usr/bin/env bash
echo "$@" > "${args}"
while [[ $# -gt 0 ]]; do if [[ "$1" == "--output" ]]; then cp "${json}" "$2"; fi; shift; done
exit ${code}
`,
  )
  chmodSync(stub, 0o755)
  const summary = join(dir, "summary.md")
  writeFileSync(summary, "")
  return { dir, stub, args, summary }
}

function scan(s) {
  const r = runStep("deploy", "imagescan", {
    CWD: s.dir,
    TRIVY_BIN: s.stub,
    RUNNER_TEMP: s.dir,
    GITHUB_STEP_SUMMARY: s.summary,
    IMAGE_REF: REF,
  })
  return { ...r, summary: readFileSync(s.summary, "utf8") }
}

test("a clean image reports none found", () => {
  const s = setup()
  const r = scan(s)
  assert.equal(r.status, 0)
  assert.equal(r.outputs["image-findings"], "0")
  assert.match(r.summary, /no fixable high or critical/)
})

test("scans the pushed digest for fixable high and critical findings only", () => {
  const s = setup()
  scan(s)
  const args = readFileSync(s.args, "utf8")
  assert.match(args, /^image /)
  assert.match(args, /--severity HIGH,CRITICAL/)
  assert.match(args, /--ignore-unfixed/)
  assert.ok(args.trim().endsWith(REF))
})

test("findings go into the summary table and a warning, the deploy stays green", () => {
  const s = setup({
    results: [
      { Target: "app (debian 12)", Vulnerabilities: [vuln("CRITICAL", "CVE-2026-1", "openssl")] },
      { Target: "node-pkg", Vulnerabilities: [vuln("HIGH", "GHSA-x", "undici"), vuln("HIGH", "GHSA-y", "tar")] },
    ],
  })
  const r = scan(s)
  assert.equal(r.status, 0)
  assert.equal(r.outputs["image-findings"], "3")
  assert.match(r.summary, /3 fixable high\/critical finding\(s\), 1 critical/)
  assert.match(r.summary, /\| CRITICAL \| CVE-2026-1 \| openssl \| 1\.0\.0 \| 1\.0\.1 \| app \(debian 12\) \|/)
  assert.match(r.stdout, /::warning::Image scan: 3 fixable/)
})

test("a trivy failure warns instead of failing the deploy", () => {
  const s = setup({ code: 2 })
  const r = scan(s)
  assert.equal(r.status, 0)
  assert.match(r.stdout, /::warning::Image scan: trivy could not scan/)
})

test("the table stops at 50 rows", () => {
  const many = Array.from({ length: 60 }, (_, i) => vuln("HIGH", `CVE-2026-${i}`, `pkg${i}`))
  const s = setup({ results: [{ Target: "t", Vulnerabilities: many }] })
  const r = scan(s)
  assert.equal(r.outputs["image-findings"], "60")
  assert.match(r.summary, /First 50 of 60 shown/)
  assert.equal(r.summary.split("\n").filter((l) => l.startsWith("| HIGH")).length, 50)
})
