import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { runStep, scratch } from "./helpers.mjs"

function parse(config, env = {}) {
  const dir = scratch()
  writeFileSync(join(dir, "pipeline.yaml"), config)
  return runStep("guard", "config", { CWD: dir, CONFIG_FILE: "pipeline.yaml", ...env })
}

/** Command outputs cross the job boundary base64-encoded; see the test below. */
const command = (outputs, key) => Buffer.from(outputs[`${key}-b64`], "base64").toString()

const minimal = `version: '3'\n`

test("a minimal v3 config gets every default", () => {
  const r = parse(minimal)
  assert.equal(r.status, 0, r.stderr)
  const o = r.outputs
  assert.equal(o.stack, "none", "nothing to detect in an empty tree")
  assert.equal(o.runner, '["ubuntu-latest"]')
  assert.equal(o.security, "true")
  assert.equal(o.lint, "true")
  assert.equal(o.test, "true")
  assert.equal(o.build, "true")
  assert.equal(o["deploy-provider"], "none")
  assert.equal(o["deploy-targets"], '[{"name":"app"}]')
  assert.equal(o["render-hook"], "false")
})

test("the stack and toolchain are detected from the tree when not configured", () => {
  const dir = scratch()
  writeFileSync(join(dir, "pipeline.yaml"), minimal)
  writeFileSync(join(dir, "package.json"), JSON.stringify({ engines: { node: ">=22" }, packageManager: "pnpm@11.0.0" }))
  writeFileSync(join(dir, "pnpm-lock.yaml"), "")
  const r = runStep("guard", "config", { CWD: dir, CONFIG_FILE: "pipeline.yaml" })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs.stack, "nodejs")
  assert.equal(r.outputs["node-version"], "22")
  assert.equal(r.outputs["package-manager"], "pnpm")
  assert.equal(r.outputs["pnpm-version"], "", "packageManager pins pnpm; the action reads it")
  assert.equal(r.outputs.cache, "pnpm")
  writeFileSync(join(dir, ".nvmrc"), "v24\n")
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x" }))
  const again = runStep("guard", "config", { CWD: dir, CONFIG_FILE: "pipeline.yaml" })
  assert.equal(again.outputs["node-version"], "24", ".nvmrc wins over engines")
  assert.equal(again.outputs["pnpm-version"], "latest", "no packageManager field: install the latest pnpm")
})

test("a devEngines.packageManager pin is left to pnpm/action-setup, like packageManager", () => {
  const dir = scratch()
  writeFileSync(join(dir, "pipeline.yaml"), minimal)
  writeFileSync(join(dir, "pnpm-lock.yaml"), "")
  const pnpmVersion = (manifest) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest))
    const r = runStep("guard", "config", { CWD: dir, CONFIG_FILE: "pipeline.yaml" })
    assert.equal(r.status, 0, r.stderr)
    return r.outputs["pnpm-version"]
  }
  // The action reads devEngines.packageManager before packageManager (v6.0.7+); passing
  // `version: latest` over it would install a pnpm the manifest does not allow.
  assert.equal(pnpmVersion({ devEngines: { packageManager: { name: "pnpm", version: "^11.0.0" } } }), "")
  assert.equal(
    pnpmVersion({ devEngines: { packageManager: { name: "pnpm", version: "11.0.0" } }, packageManager: "pnpm@11.0.0" }),
    "",
  )
  assert.equal(pnpmVersion({ devEngines: { packageManager: { name: "pnpm" } } }), "latest", "a name without a version pins nothing")
  assert.equal(pnpmVersion({ devEngines: { packageManager: { name: "npm", version: "10.0.0" } } }), "latest")
  assert.equal(pnpmVersion({ packageManager: "yarn@4.0.0" }), "latest")
})

test("a boolean that is not a boolean is a configuration error", () => {
  const r = parse(`version: '3'\nlint:\n  enable: yes please\n`)
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /::error::.*true or false/)
})

test("a v2 config is refused loudly instead of half-working", () => {
  const r = parse(`version: '2.0'\nstack: nodejs\ndeployment:\n  provider: vercel\n`)
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /::error::.*version/)
})

test("a missing config file is a configuration error, not a green run", () => {
  const r = runStep("guard", "config", { CWD: scratch(), CONFIG_FILE: "nope.yaml" })
  assert.equal(r.status, 1)
})

test("runner labels come from config, then PIPELINE_RUNNER, then ubuntu-latest", () => {
  assert.equal(parse(minimal, { PIPELINE_RUNNER: '["self-hosted","mainz-homelab"]' }).outputs.runner, '["self-hosted","mainz-homelab"]')
  assert.equal(
    parse(`version: '3'\nrunner:\n  labels: [self-hosted, mainz-homelab, linux, x64]\n`, { PIPELINE_RUNNER: '["x"]' }).outputs.runner,
    '["self-hosted","mainz-homelab","linux","x64"]',
  )
})

test("stack, runtime and the check commands pass through", () => {
  const r = parse(`version: '3'
stack: nodejs
runtime:
  node_version: 26.8.1
security:
  trufflehog: false
lint:
  command: pnpm lint
test:
  command: bash scripts/ci-test.sh
  coverage: false
build:
  enable: false
`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs.stack, "nodejs")
  assert.equal(r.outputs["node-version"], "26.8.1")
  assert.equal(r.outputs.trufflehog, "false")
  assert.equal(r.outputs["dependency-review"], "true")
  assert.equal(r.outputs["vulnerability-scan"], "true")
  assert.equal(r.outputs["image-scan"], "true")
  assert.equal(command(r.outputs, "lint-command"), "pnpm lint")
  assert.equal(command(r.outputs, "test-command"), "bash scripts/ci-test.sh")
  assert.equal(r.outputs.build, "false")
})

test("a multi-line build command survives as one output", () => {
  const r = parse(`version: '3'\nbuild:\n  command: |\n    set -a\n    pnpm build\n`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(command(r.outputs, "build-command"), "set -a\npnpm build")
})

test("docker-ghcr images become the Deploy matrix, with the first image primary", () => {
  const r = parse(`version: '3'
deploy:
  provider: docker-ghcr
  docker:
    images:
      - name: default
        dockerfile: docker/unraid/Dockerfile
        context: .
        platforms: linux/amd64
      - name: cron
        dockerfile: docker/unraid/cron.Dockerfile
  render:
    hook: true
`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs["deploy-provider"], "docker-ghcr")
  const targets = JSON.parse(r.outputs["deploy-targets"])
  assert.deepEqual(targets.map((t) => t.name), ["default", "cron"])
  assert.equal(targets[0].dockerfile, "docker/unraid/Dockerfile")
  assert.equal(r.outputs["primary-target"], "default")
  assert.equal(r.outputs["render-hook"], "true")
})

test("vercel and cloudflare-workers carry their provider settings", () => {
  const v = parse(`version: '3'\ndeploy:\n  provider: vercel\n  vercel:\n    scope: navigaite\n`)
  assert.equal(v.outputs["deploy-provider"], "vercel")
  assert.equal(v.outputs["vercel-scope"], "navigaite")
  assert.equal(v.outputs["deploy-targets"], '[{"name":"app"}]')
  const c = parse(`version: '3'\ndeploy:\n  provider: cloudflare-workers\n  cloudflare:\n    config: wrangler.jsonc\n    build_command: npm run build\n`)
  assert.equal(c.outputs["cloudflare-config"], "wrangler.jsonc")
  assert.equal(command(c.outputs, "cloudflare-build-command"), "npm run build")
})

test("a vercel preview alias passes through and must be a hostname", () => {
  const ok = parse(`version: '3'\ndeploy:\n  provider: vercel\n  vercel:\n    preview_alias: my-app-dev.vercel.app\n`)
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.outputs["vercel-preview-alias"], "my-app-dev.vercel.app")
  assert.equal(parse(minimal).outputs["vercel-preview-alias"], "", "no alias unless configured")
  const bad = parse(`version: '3'\ndeploy:\n  provider: vercel\n  vercel:\n    preview_alias: https://my-app-dev.vercel.app\n`)
  assert.equal(bad.status, 1)
  assert.match(bad.stdout + bad.stderr, /::error::.*preview_alias/)
})

test("an unknown provider is refused", () => {
  const r = parse(`version: '3'\ndeploy:\n  provider: digitalocean\n`)
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /::error::.*provider/)
})

test("command strings cross the job boundary base64-encoded", () => {
  // GitHub scans job outputs and silently drops any it thinks holds a
  // credential — "Skip output 'build-command' since it may contain secret."
  // maxbec/crewdo#137 lost a build command that inlined CI dummy env vars this
  // way: Guard wrote it, the Check job received an empty BUILD_COMMAND, and the
  // fallback `pnpm run build` ran instead. Base64 keeps the value opaque.
  const buildCommand =
    "DATABASE_URL=postgres://u:p@localhost:5432/db BETTER_AUTH_SECRET=ci-secret-mit-mindestens-32-zeichen pnpm build"
  const r = parse(`version: '3'\nbuild:\n  command: ${buildCommand}\n`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs["build-command"], undefined, "the plaintext output is gone, not merely unused")
  assert.equal(command(r.outputs, "build-command"), buildCommand)
})

test("every configured command is encoded, and an absent one stays empty", () => {
  const r = parse(
    `version: '3'\nlint:\n  command: pnpm lint\ntest:\n  command: |\n    pnpm test\n    pnpm test:e2e\ndeploy:\n  provider: vercel\n  vercel:\n    build_command: pnpm build:vercel\n`,
  )
  assert.equal(r.status, 0, r.stderr)
  assert.equal(command(r.outputs, "lint-command"), "pnpm lint")
  assert.equal(command(r.outputs, "test-command"), "pnpm test\npnpm test:e2e", "a block scalar keeps its line breaks")
  assert.equal(command(r.outputs, "vercel-build-command"), "pnpm build:vercel")
  assert.equal(command(r.outputs, "build-command"), "", "nothing configured decodes to nothing")
  assert.equal(command(r.outputs, "cloudflare-build-command"), "")
})

test("artifact paths pass through as plain outputs and default to empty", () => {
  const none = parse(minimal)
  assert.equal(none.status, 0, none.stderr)
  assert.equal(none.outputs["artifact-path"], "", "no build artifact unless configured")
  assert.equal(none.outputs["test-artifact-path"], "", "no test artifact unless configured")
  const r = parse(`version: '3'\ntest:\n  artifact_path: test-results\nbuild:\n  artifact_path: dist/**\n`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs["test-artifact-path"], "test-results")
  assert.equal(r.outputs["artifact-path"], "dist/**")
})

test("runtime.dependency_cache: false leaves a store that outlives the job alone", () => {
  const dir = scratch()
  writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@11.0.0" }))
  writeFileSync(join(dir, "pnpm-lock.yaml"), "")
  const cache = (config, env = {}) => {
    writeFileSync(join(dir, "pipeline.yaml"), config)
    const r = runStep("guard", "config", { CWD: dir, CONFIG_FILE: "pipeline.yaml", ...env })
    return { status: r.status, cache: r.outputs.cache, dependencyCache: r.outputs["dependency-cache"], stdout: r.stdout }
  }
  assert.equal(cache(minimal).cache, "pnpm", "on by default")
  assert.equal(cache(minimal).dependencyCache, "true")
  assert.equal(cache(`${minimal}runtime:\n  dependency_cache: true\n`).cache, "pnpm")
  assert.equal(cache(`${minimal}runtime:\n  dependency_cache: false\n`).cache, "")
  assert.equal(cache(`${minimal}runtime:\n  dependency_cache: false\n`).dependencyCache, "false", "trunk's cache follows")

  // A self-hosted runner keeps its store and uploads slowly: off unless asked for.
  const homelab = { PIPELINE_RUNNER: '["self-hosted","mainz-homelab"]' }
  assert.equal(cache(minimal, homelab).cache, "", "off by default on a self-hosted runner")
  assert.equal(cache(minimal, homelab).dependencyCache, "false")
  assert.equal(cache(`${minimal}runner:\n  labels: [self-hosted, crewsy-unraid]\n`).cache, "", "labels from the config count too")
  assert.equal(cache(`${minimal}runtime:\n  dependency_cache: true\n`, homelab).cache, "pnpm", "an explicit true wins")
  assert.equal(cache(`${minimal}runner:\n  labels: [ubuntu-latest]\n`, homelab).cache, "pnpm", "a hosted label in the config overrides the variable")
  const bad = cache(`${minimal}runtime:\n  dependency_cache: "no"\n`)
  assert.notEqual(bad.status, 0, "a typo fails Guard instead of silently caching")
  assert.match(bad.stdout, /dependency_cache must be true or false/)
})

test("runtime.build_cache is off unless asked for, and follows the dependency cache", () => {
  const dir = scratch()
  writeFileSync(join(dir, "package.json"), "{}")
  writeFileSync(join(dir, "pnpm-lock.yaml"), "")
  const run = (config, env = {}) => {
    writeFileSync(join(dir, "pipeline.yaml"), config)
    return runStep("guard", "config", { CWD: dir, CONFIG_FILE: "pipeline.yaml", ...env })
  }
  assert.equal(run(minimal).outputs["build-cache"], "false")
  assert.equal(run(`${minimal}runtime:\n  build_cache: true\n`).outputs["build-cache"], "true")
  assert.equal(run(`${minimal}runtime:\n  build_cache: false\n`).outputs["build-cache"], "false")
  const homelab = { PIPELINE_RUNNER: '["self-hosted","mainz-homelab"]' }
  assert.equal(run(`${minimal}runtime:\n  build_cache: true\n`, homelab).outputs["build-cache"], "false", "a runner that keeps its disk keeps its own")
  assert.equal(run(`${minimal}runtime:\n  build_cache: true\n  dependency_cache: true\n`, homelab).outputs["build-cache"], "true")
  const bad = run(`${minimal}runtime:\n  build_cache: yes please\n`)
  assert.notEqual(bad.status, 0)
  assert.match(bad.stdout, /build_cache must be true or false/)
})

test("the Docker layer cache is off on a hosted runner and local on a self-hosted one unless the config names a backend", () => {
  const homelab = { PIPELINE_RUNNER: '["self-hosted","mainz-homelab"]' }
  const backend = (config, env = {}) => parse(config, env).outputs["docker-cache-backend"]
  assert.equal(backend(minimal), "none", "a release's cache scope is its tag, which no later release reads")
  assert.equal(backend(minimal, homelab), "local", "a homelab uplink does not carry every layer")
  assert.equal(backend(`${minimal}runner:\n  labels: [self-hosted, crewsy-unraid]\n`), "local")
  assert.equal(backend(`${minimal}deploy:\n  docker:\n    cache_backend: gha\n`, homelab), "gha", "an explicit backend wins")
  assert.equal(backend(`${minimal}deploy:\n  docker:\n    cache_backend: none\n`), "none")
  const bad = parse(`${minimal}deploy:\n  docker:\n    cache_backend: registry\n`)
  assert.notEqual(bad.status, 0, "a backend the Deploy action does not know fails Guard")
  assert.match(bad.stdout, /cache_backend must be gha, local or none/)
})

test("a release: block is validated, not refused", () => {
  const r = parse(
    `version: '3'\nrelease:\n  version_files: [package.json, apps/web/package.json]\n  changelog_show_hidden: false\n  release_as: 2.0.0\n`,
  )
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(parse(`version: '3'\nrelease: {}\n`).status, 0, "an empty block is fine")
  assert.equal(
    parse(`version: '3'\nrelease:\n  version_files: []\n`).status,
    0,
    "an empty list releases with the tag and the changelog only",
  )
  assert.equal(parse(`version: '3'\nrelease:\n  release_as: '10.20.30'\n`).status, 0, "a quoted version is a string too")
})

test("an unknown or mistyped release key fails Guard and names the key", () => {
  const bad = [
    [`release:\n  versionFiles: [package.json]\n`, /release\.versionFiles/],
    [`release:\n  version_files: package.json\n`, /release\.version_files/],
    [`release:\n  version_files: [package.json, 3]\n`, /release\.version_files/],
    [`release:\n  version_files: ['']\n`, /release\.version_files/],
    [`release:\n  changelog_show_hidden: 'yes'\n`, /release\.changelog_show_hidden/],
    [`release:\n  release_as: 2.0\n`, /release\.release_as/],
    [`release:\n  release_as: v2.0.0\n`, /release\.release_as/],
    [`release:\n  release_as: 2.0.0-beta.1\n`, /release\.release_as/],
    [`release: package.json\n`, /release must be a mapping/],
  ]
  for (const [block, message] of bad) {
    const r = parse(`version: '3'\n${block}`)
    assert.equal(r.status, 1, block)
    assert.match(r.stdout + r.stderr, /::error::/, block)
    assert.match(r.stdout + r.stderr, message, block)
  }
})

test("the v2 blocks deployment: and pipeline: are still refused", () => {
  for (const key of ["deployment", "pipeline"]) {
    const r = parse(`version: '3'\n${key}:\n  provider: vercel\n`)
    assert.equal(r.status, 1, key)
    assert.match(r.stdout + r.stderr, new RegExp(`::error::.*${key}`), key)
    assert.doesNotMatch(r.stdout + r.stderr, /belong to/, "the message says what to do, not who owns releases")
  }
})

// --- test.pr_command: the switch for the two depths of Check -----------------

test("test.pr_command is encoded like the other commands and switches fast mode on", () => {
  const r = parse(`version: '3'\ntest:\n  command: pnpm test\n  pr_command: pnpm test:affected\n`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(command(r.outputs, "test-pr-command"), "pnpm test:affected")
  assert.equal(command(r.outputs, "test-command"), "pnpm test", "the full command is untouched")
  assert.equal(r.outputs["fast-mode"], "true")
  assert.equal(r.outputs["test-pr-command"], undefined, "never in plaintext")
  const block = parse(`version: '3'\ntest:\n  pr_command: |\n    pnpm test:unit\n    pnpm test:smoke\n`)
  assert.equal(command(block.outputs, "test-pr-command"), "pnpm test:unit\npnpm test:smoke")
  assert.equal(block.outputs["fast-mode"], "true", "fast mode needs no test.command")
})

test("without test.pr_command fast mode is off and the command is empty", () => {
  for (const config of [
    minimal,
    `version: '3'\ntest:\n  command: pnpm test\n`,
    `version: '3'\ntest:\n  pr_command: ''\n`,
    `version: '3'\ntest:\n  pr_command: "  "\n`,
    `version: '3'\ntest:\n  pr_command:\n`,
    `version: '3'\ntest:\n  pr_command: null\n`,
  ]) {
    const r = parse(config)
    assert.equal(r.status, 0, `${JSON.stringify(config)}: ${r.stderr}`)
    assert.equal(r.outputs["fast-mode"], "false", JSON.stringify(config))
    assert.equal(command(r.outputs, "test-pr-command"), "", JSON.stringify(config))
  }
})

test("a test.pr_command that is not a string is a configuration error", () => {
  for (const value of ["true", "3", "[pnpm, test]", "{run: pnpm test}"]) {
    const r = parse(`version: '3'\ntest:\n  pr_command: ${value}\n`)
    assert.equal(r.status, 1, value)
    assert.match(r.stdout, /::error::pipeline\.yaml: test\.pr_command must be a string/, value)
    assert.equal(r.outputs["fast-mode"], undefined, `no mode from a bad value: ${value}`)
  }
})

test("test.pr_command adds two outputs and changes no other", () => {
  // The outputs a config without it produced before the depths existed, in
  // the order the step writes them. A repository that does not opt in gets
  // these, byte for byte, plus an empty command and fast-mode=false.
  const before = [
    "stack", "node-version", "python-version", "package-manager", "runner", "cache", "dependency-cache", "build-cache",
    "pnpm-version", "security", "trufflehog", "dependency-review", "vulnerability-scan", "image-scan", "fail-on-secrets", "fail-on-vulnerabilities", "lint",
    "lint-command-b64", "test", "test-command-b64", "test-artifact-path", "build", "build-command-b64", "artifact-path",
    "deploy-provider", "deploy-targets", "primary-target", "vercel-scope", "vercel-preview-alias",
    "vercel-build-command-b64", "cloudflare-config", "cloudflare-build-command-b64", "docker-cache-backend", "render-hook",
  ]
  const added = ["test-pr-command-b64", "fast-mode"]
  const config = `version: '3'
stack: nodejs
runtime:
  node_version: 24.1.0
lint:
  command: pnpm lint
test:
  command: pnpm test
  artifact_path: test-results
build:
  command: pnpm build
deploy:
  provider: vercel
  vercel:
    scope: team
`
  const without = parse(config)
  assert.equal(without.status, 0, without.stderr)
  assert.deepEqual(Object.keys(without.outputs).filter((k) => !added.includes(k)), before)
  assert.deepEqual(Object.keys(without.outputs).filter((k) => added.includes(k)), added)
  const withIt = parse(config.replace("  command: pnpm test\n", "  command: pnpm test\n  pr_command: pnpm test:fast\n"))
  assert.equal(withIt.status, 0, withIt.stderr)
  assert.notEqual(withIt.outputs["test-pr-command-b64"], without.outputs["test-pr-command-b64"])
  for (const key of before) assert.equal(withIt.outputs[key], without.outputs[key], key)
  assert.equal(without.stdout, withIt.stdout, "the step's log line is the same")
})

test("security.vulnerability_scan can be switched off", () => {
  const r = parse(`version: '3'
security:
  vulnerability_scan: false
`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs["vulnerability-scan"], "false")
})

test("security.image_scan can be switched off", () => {
  const r = parse(`version: '3'
security:
  image_scan: false
`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.outputs["image-scan"], "false")
})
