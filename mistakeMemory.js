const path = require("node:path")
const { redact } = require("./log")

function note(value) {
  return redact([value].flat().filter(item => typeof item === "string").join(" ")).slice(0, 400)
}

function createMistakeMemory(db) {
  const databases = db.prepare("PRAGMA database_list").all()
  if (!databases.some(database => database.name === "mistakes")) {
    const main = databases.find(database => database.name === "main").file
    const file = main ? path.join(path.dirname(main), path.parse(main).name + "-mistakes.sqlite") : ":memory:"
    db.prepare("ATTACH DATABASE ? AS mistakes").run(file)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS mistakes.fixes (
    project TEXT NOT NULL, run TEXT NOT NULL, version INTEGER NOT NULL,
    review_revision INTEGER NOT NULL, recorded_at TEXT NOT NULL, lesson TEXT NOT NULL,
    PRIMARY KEY(run, version)
  );
  CREATE INDEX IF NOT EXISTS mistakes.fixes_by_project ON fixes(project, recorded_at DESC)`)
  const insert = db.prepare("INSERT INTO mistakes.fixes VALUES(?,?,?,?,?,?) ON CONFLICT(run,version) DO NOTHING")
  const recent = db.prepare("SELECT lesson FROM mistakes.fixes WHERE project=? ORDER BY recorded_at DESC, rowid DESC LIMIT 6")

  function remember(run, events, revision) {
    const current = events.filter(event => event.version === run.version)
    const defects = current.filter(event => event.type === "DEFECTS")
    if (!defects.length) return
    const fix = current.findLast(event => event.type === "IMPLEMENTATION")
    const qa = current.findLast(event => event.type === "QA_REPORT")
    if (!fix || fix.revision <= defects.at(-1).revision || !qa || qa.revision <= fix.revision ||
        qa.artifact.status !== "PASS" || qa.artifact.exception) return

    const problems = defects.flatMap(event => event.artifact.map(defect => {
      if (defect.review) return note(defect.review.findings)
      if (!defect.criterionId) return "Failed test suite: " + note(defect.suite)
      return note(defect.expected) + " — " + note(defect.observed)
    }))
    const lesson = {
      mistakes: [...new Set(problems)].slice(0, 6),
      correction: note(fix.artifact.summary),
      regressionChecks: [...new Set(qa.artifact.cases.map(test => note(test.reproduction)))].slice(0, 4),
      suites: qa.artifact.evidence.map(test => note(test.suite)).slice(0, 8)
    }
    insert.run(run.project, run.id, run.version, revision, new Date().toISOString(), JSON.stringify(lesson))
  }
  return { remember, recent: project => recent.all(project).map(row => JSON.parse(row.lesson)) }
}

module.exports = { createMistakeMemory }
