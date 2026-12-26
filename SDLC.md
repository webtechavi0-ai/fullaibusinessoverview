# Software lifecycle

Open **Software lifecycle** on the dashboard and enter a product request. Main Brain can also route software requests here. Sending an implementation task directly to Developer starts intake. Select a task to inspect its current agent, outstanding questions and versioned artifacts. Chat and live voice can read the selected project's software task statuses.

The Product Owner collects decisions. Research records the repository baseline and sources. The Planner links requirements to acceptance criteria. The Plan Debugger reviews each requirement and criterion independently. The chat shows the outstanding questions. Answer them in the panel, or send `continue` in the chat that opened the task to delegate requirement choices to the Product Owner. **Continue with suggested defaults** does the same for the task selected in the panel. The Product Owner records assumptions in a new specification version on the same task. Missing essential facts can still require an answer. The revised requirements return through planning and review before the Product Owner confirms the plan.

The dashboard asks for the backend's `SDLC_APPROVAL_TOKEN` at each human gate. Review the specification before authorizing development, the candidate changes and QA evidence before approving implementation, and the package and destination before authorizing deployment. This local installation treats possession of the token as the operator credential. Keep it in the backend environment and enter it only in the approval field. Restart the backend after editing its environment.

## Connect an existing project

Set `SDLC_PROJECTS_FILE` to the absolute path of a JSON file on the backend host. Each key is the exact project name from the selector. The empty key refers to the workspace with no selected project. Configure the project before starting research so its approved version includes the source commit, test suites and release target.

```json
{
  "Example project": {
    "repo": "/absolute/path/to/repository",
    "files": ["package.json", "src/add.js", "test/add.test.js"],
    "image": "node:24-alpine",
    "tests": {
      "unit": ["node", "--test", "test/add.test.js"]
    },
    "target": "example-staging",
    "deploy": "/absolute/path/to/operator-hooks/deploy",
    "verify": "/absolute/path/to/operator-hooks/verify"
  }
}
```

`files` selects committed text files the provider may inspect. Include the source and tests relevant to the requested change. The runner takes its baseline from Git HEAD. QA and release use temporary candidates built from that commit plus the reviewed changes. The artifacts show complete before and after text, including new and deleted files. Use **Download candidate files** to inspect a tar.gz package containing the reconstructed candidate. For a new project, omit `repo` and `files` to start with an empty baseline.

## Test and release evidence

Provide a locally installed Docker image with the required toolchain and dependencies. Each named test command runs inside that image against the candidate, with networking disabled. Configure the project's relevant unit, integration, API, browser, build and regression commands. Tests should print evidence that identifies the observed behavior for each criterion. Missing runners or missing coverage keep the gate open. QA records the suite output and a criterion-by-criterion assessment. Failed candidates return to Developer and are retested. An operator can document an exception for optional criteria when all mandatory criteria and configured suites passed.

Release hooks are executable programs supplied by the operator, outside the candidate repository. The backend invokes each as `hook candidate_directory target release_id`. The deploy hook must deploy exactly that candidate to the configured target and handle repeated calls with the same release ID idempotently. The verify hook must check the deployed version and its health. Return a nonzero exit status on failure and write confirmation evidence to stdout on success. Supply rollout credentials through the hook's operating environment. The backend stores returned evidence in the release history, so keep secrets out of stdout.

A task without runner configuration can collect requirements and produce a reviewable candidate. QA waits for a configured test environment. Deployment requires configured release hooks, a target, and separate human authorization. A change in project configuration requires a new reviewed version. After an interruption during deployment, reconcile the target with the recorded release ID before explicitly retrying.

## History and changes

The project selector scopes tasks and artifacts. Each transition records the state, actor, timestamp, version and trigger in SQLite. A change request invalidates the current gate decisions for subsequent work and retains earlier artifacts. An answer to a blocking question also opens a new version. The request, research, plan, code changes, QA results, reviews, approvals, rollout and verification form the final report. Clearing all project chats cancels active software tasks and retains their audit trails.

## Chat, coding and verified fixes

Set `CHAT_ROUTING=hybrid` in the backend environment. Text conversation and coordination use the installed `OLLAMA_MODEL`. Approved implementation, defect repairs, QA and code review use Gemini with `CODING_MODEL` (default `gemini-3.8-flash`) and `GEMINI_API_KEY`. Live audio uses its existing Gemini Live configuration. Connections shows the effective text model per role.

The backend creates `projects-mistakes.sqlite` beside `projects.sqlite` (including in the Docker data volume). With a custom database filename it uses the same stem plus `-mistakes.sqlite`. For a corrected implementation, a passing QA run and approved code review together record one entry per task version. Entries contain the observed problems, correction summary, regression checks and test suites. The developer receives the six latest entries from the current project when implementing or fixing code. To inspect the journal locally, run `sqlite3 -readonly projects-mistakes.sqlite 'SELECT project, recorded_at, lesson FROM fixes ORDER BY recorded_at DESC LIMIT 6'`.
