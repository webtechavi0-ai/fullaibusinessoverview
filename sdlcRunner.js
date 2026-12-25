// The operator selects repository files, test commands and deployment hooks per project.
// Model output can supply file contents, never executable command lines or destinations.
const fs = require("node:fs/promises")
const path = require("node:path")
const os = require("node:os")
const { randomUUID, createHash } = require("node:crypto")
const { execFile } = require("node:child_process")
const run = require("node:util").promisify(execFile)

function filePath(name) {
  if (typeof name !== "string" || !name || name.includes("\\") || name.includes("\0") || path.isAbsolute(name) ||
      name.split("/").some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git")) throw Error("Invalid candidate file path.")
  return name
}
async function configuration(project) {
  if (!process.env.SDLC_PROJECTS_FILE) return {}
  const all = JSON.parse(await fs.readFile(process.env.SDLC_PROJECTS_FILE, "utf8"))
  return Object.hasOwn(all, project) ? all[project] : {}
}
function fingerprint(config) {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex")
}
async function inspect(project, signal) {
  const config = await configuration(project)
  const files = []
  let commit = null
  if (config.repo) {
    const git = (...args) => run("git", ["-C", config.repo, ...args], { signal, maxBuffer: 1024 * 1024 })
    commit = (await git("rev-parse", "--verify", "HEAD")).stdout.trim()
    if (!config.files?.length) throw Error("Select the tracked files to inspect in SDLC_PROJECTS_FILE.")
    for (const name of config.files) {
      filePath(name)
      const tree = (await git("ls-tree", commit, "--", name)).stdout
      if (!/^100(644|755) blob /.test(tree)) throw Error("Select a regular tracked file: " + name)
      const content = (await git("show", commit + ":" + name)).stdout
      if (content.includes("\0")) throw Error("Select a text file: " + name)
      files.push({ path: name, content, executable: tree.startsWith("100755") })
    }
  }
  return { commit, files, repository: config.repo || null, configuration: fingerprint(config), target: config.target || null,
    workspace: config.repo ? "Selected tracked files at the recorded commit" : "New isolated project",
    testSuites: Object.keys(config.tests || {}) }
}
function candidate(base, approvedPaths, edits, previous = []) {
  if (!Array.isArray(edits) || !edits.length) throw Error("Developer must provide file changes.")
  const changes = new Map(previous.map(item => [item.path, item]))
  const seen = new Set()
  for (const edit of edits) {
    const name = filePath(edit.path)
    if (seen.has(name) || !approvedPaths.includes(name)) throw Error("Duplicate or unapproved path: " + name)
    seen.add(name)
    if (edit.content !== null && typeof edit.content !== "string") throw Error("Missing file content for " + name)
    const before = base.files.find(f => f.path === name)?.content ?? null
    if (edit.content === before) changes.delete(name)
    else changes.set(name, { path: name, before, content: edit.content })
  }
  if (!changes.size) throw Error("No changes relative to the approved baseline.")
  return [...changes.values()]
}
async function validatePaths(project, base, paths, signal) {
  if (!base.commit) return
  const config = await checkedConfig(project, base)
  for (const name of paths) {
    const found = await run("git", ["-C",config.repo,"--literal-pathspecs","ls-tree",base.commit,"--",filePath(name)], {signal})
    if (found.stdout && !base.files.some(f=>f.path===name)) throw Error("Select the existing file in the project manifest for research and review: " + name)
  }
}
async function inWorkspace(config, base, changes, signal, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sdlc-"))
  const dir = path.join(root, "candidate")
  try {
    await fs.mkdir(dir)
    if (base.commit) {
      const archive = path.join(root,"base.tar")
      await run("git", ["-C",config.repo,"archive","--format=tar","-o",archive,base.commit], {signal})
      await run("tar", ["-xf",archive,"-C",dir], {signal})
    }
    for (const change of [...(base.overlay || []), ...changes]) {
      signal.throwIfAborted()
      const parts = filePath(change.path).split("/")
      let dest = dir
      // Never follow a repository link when applying a generated edit.
      for (const part of parts) {
        dest = path.join(dest,part)
        const stat = await fs.lstat(dest).catch(e=>{ if(e.code!=="ENOENT") throw e })
        if (stat?.isSymbolicLink()) throw Error("Candidate edit crosses a symlink: " + change.path)
      }
      if (change.content === null) await fs.rm(dest,{force:true})
      else {
        await fs.mkdir(path.dirname(dest),{recursive:true})
        await fs.writeFile(dest,change.content)
      }
    }
    return await fn(dir)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
}

async function checkedConfig(project, base) {
  const config = await configuration(project)
  if (fingerprint(config) !== base.configuration) throw Error("Project runner settings changed. Submit a change request to review the new baseline and destination.")
  return config
}
async function verifyCandidate(project, base, changes, signal) {
  const config = await checkedConfig(project, base)
  return inWorkspace(config, base, changes, signal, async dir => {
    for (const change of changes) {
      const dest = path.join(dir,change.path)
      if (change.content === null) {
        const stat = await fs.lstat(dest).catch(e=>{if(e.code!=="ENOENT") throw e})
        if (stat) throw Error("Candidate deletion failed: "+change.path)
      } else if ((await fs.readFile(dest,"utf8")) !== change.content) throw Error("Candidate write failed: "+change.path)
    }
    return createHash("sha256").update(JSON.stringify([base.commit,changes])).digest("hex")
  })
}
async function bundle(project, base, changes, signal) {
  const config = await checkedConfig(project, base)
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),"sdlc-package-"))
  const file = path.join(temp,"candidate.tar.gz")
  const cleanup = () => fs.rm(temp,{recursive:true,force:true})
  try {
    await inWorkspace(config,base,changes,signal,dir=>run("tar",["-czf",file,"-C",dir,"."],{signal,timeout:120000}))
    return {file,cleanup}
  } catch (e) { await cleanup(); throw e }
}
async function tests(project, base, changes, signal) {
  const config = await checkedConfig(project, base)
  if (!config.image || !Object.keys(config.tests || {}).length) throw Error("QA is NOT_TESTED. Configure a local test image and named test commands for this project.")
  return inWorkspace(config, base, changes, signal, async dir => {
    const results = []
    for (const [suite, command] of Object.entries(config.tests)) {
      if (!Array.isArray(command) || !command.length || !command.every(arg => typeof arg === "string")) throw Error("Invalid test command: " + suite)
      const name = "sdlc-" + randomUUID()
      try {
        const { stdout, stderr } = await run("docker", ["run", "--name", name, "--rm", "--pull=never", "--network=none",
          "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=1g", "--cpus=2",
          "-v", dir + ":/work", "-w", "/work", config.image, ...command], { signal, timeout: 180000, maxBuffer: 1024 * 1024 })
        results.push({ suite, status: "PASS", output: (stdout + stderr).slice(-12000) })
      } catch (e) {
        signal.throwIfAborted()
        if (typeof e.code !== "number" || [125,126,127].includes(e.code) || e.killed) throw Error("QA runner blocked: " + (e.stderr || e.message).slice(-1000))
        results.push({ suite, status: "FAIL", output: (e.stdout + e.stderr).slice(-12000) })
      } finally { await run("docker", ["rm", "-f", name], { timeout: 10000 }).catch(() => {}) }
    }
    return results
  })
}
async function release(action, project, base, changes, id, signal) {
  const config = await checkedConfig(project, base)
  if (!config.target || ![config.deploy,config.verify].every(h => typeof h === "string" && path.isAbsolute(h))) {
    throw Error("Configure a release target and absolute deploy and verify hook paths before authorizing release.")
  }
  return inWorkspace(config, base, changes, signal, async dir => {
    const { stdout } = await run(config[action], [dir, config.target, id], { signal, timeout: 180000, maxBuffer: 1024 * 1024 })
    if (!stdout.trim()) throw Error("Release hook must return deployment or health evidence.")
    return { target: config.target, releaseVersion: id, evidence: stdout.trim().slice(-12000) }
  })
}
module.exports = { inspect, candidate, tests, release, filePath, validatePaths, verifyCandidate, bundle }
