import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vite-plus/test"

import { EXIT } from "../src/exit-codes.ts"
import { sha256 } from "../src/hash.ts"
import type { NextStep } from "../src/next.ts"
import { addInnovation, commitAll, copyFixture, exec, FIXTURES_DIR, gitInit } from "./helpers.ts"

interface Answer {
  study?: string
  next: NextStep
  others: NextStep[]
}

const ask = (dir: string, ...options: string[]): Answer => {
  const result = exec(["next", dir, "--json", ...options])
  expect(result.exit, result.err).toBe(EXIT.OK)
  return JSON.parse(result.out) as Answer
}

const VALUES: Record<string, string> = {
  "<member>": "alice",
  "<id>": "alice",
  "<name>": "Alice Example",
  "<type>": "document",
  "<advance|new>": "advance",
  "<stat|table|chart|matrix|text>": "table",
  "<alias=path>": "s=../study",
  "<public|internal>": "public",
}

/** Runs a command as `next` printed it, with its placeholders filled in, so the test also shows that the commands work as given. */
function runPrinted(command: string): void {
  const [program, ...argv] = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!)
  expect(program).toBe("paperflow")
  const result = exec(argv.map((a) => VALUES[a] ?? a.replace(/<[^>]*>/g, "text")))
  expect(result.exit, `${command}\n${result.out}${result.err}`).toBe(EXIT.OK)
}

/** Asks for the next step, checks its name and runs its commands. */
function take(dir: string, step: string): NextStep {
  const { next } = ask(dir)
  expect(next.step, JSON.stringify(next, null, 2)).toBe(step)
  for (const command of next.commands) runPrinted(command)
  return next
}

describe("paperflow next", () => {
  it("leads from an empty folder to a finished study, one step at a time", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "paperflow-next-")), "commute")
    const at = (file: string) => join(dir, file)
    const edit = (file: string, change: (text: string) => string) => writeFileSync(at(file), change(readFileSync(at(file), "utf8")))

    take(dir, "create-study")
    edit("TEAM.yaml", (t) => t.replace(/from: \S+/, "from: 2026-12-01"))

    take(dir, "create-hypothesis")
    expect(take(dir, "describe-hypothesis").commands).toEqual([`paperflow assign H-001 innovation ${dir} --to <member>`])
    edit("hypotheses/H-001.yaml", (t) => t.replace('statement: ""', "statement: Multiplication of integers is commutative.").replace('prediction: ""', "prediction: No sampled pair differs."))

    expect(take(dir, "create-innovation")).toMatchObject({ hypothesis: "H-001", stage: "innovation", skill: "survey-innovation", assignee: "alice" })
    take(dir, "establish-innovation")
    edit("innovations/I-001.yaml", (t) =>
      t.replace('statement: ""', "statement: A recorded check.").replace("search: []", 'search: [{where: "the notes", query: "commutative", date: 2026-12-20, by: alice}]'),
    )
    expect(take(dir, "assess-innovation").ask).toBe("Has this been done already?")
    appendFileSync(at("innovations/I-001.yaml"), "assessment: {result: not_done, by: alice, date: 2026-12-20, reasons: No recorded check was found.}\n")

    expect(take(dir, "create-question").skill).toBe("draft-questions")
    take(dir, "declare-dataset")
    take(dir, "declare-product")

    expect(take(dir, "write-rule").files).toEqual(["hypotheses/H-001.yaml"])
    edit("hypotheses/H-001.yaml", (t) =>
      t.replace(
        "changes: []",
        [
          "decision_rule:",
          "  version: 1",
          "  frozen_at: 2026-12-20",
          "  questions: [Q-001]",
          "  tests:",
          '    - {id: T1, question: Q-001, product: P-001, where: {domain: integer}, field: violations, op: "==", value: 0}',
          "  support_if: {all: [T1]}",
          "changes:",
          '  - {date: 2026-12-20, what: "Created"}',
        ].join("\n"),
      ),
    )
    take(dir, "freeze-rule")

    take(dir, "collect-data")
    // The manifest was written over an empty dataset, so the data step stays until there are files.
    mkdirSync(at("data/D-001/raw"), { recursive: true })
    writeFileSync(at("data/D-001/raw/pairs.csv"), "a,b,ab,ba\n2,3,6,6\n")
    take(dir, "collect-data")

    const build = ask(dir).next
    expect(build).toMatchObject({ step: "build-product", files: ["products/P-001/product.json"] })
    mkdirSync(at("products/P-001"), { recursive: true })
    writeFileSync(at("products/P-001/data.csv"), "domain,violations\ninteger,0\n")
    writeFileSync(
      at("products/P-001/product.json"),
      JSON.stringify({
        id: "P-001",
        schema_version: "1.0",
        kind: "table",
        title: "Check",
        question: "Do pairs commute?",
        answers: ["Q-001"],
        tests: ["H-001"],
        inputs: [{ ref: "D-001", sha256: "" }],
        rules: [],
        code: {},
        params: {},
        outputs: [{ role: "data", path: "data.csv", sha256: "" }],
        key: ["domain"],
        columns: [
          { name: "domain", type: "string", role: "key" },
          { name: "violations", type: "int", role: "measure" },
        ],
        limits: [{ text: "A sample is not a proof.", severity: "warn" }],
        status: "ok",
      }),
    )
    for (const command of build.commands) runPrinted(command)

    take(dir, "judge-hypothesis")
    appendFileSync(at("hypotheses/H-001.yaml"), "verdict: {status: supported, judged_by: alice, judged_at: 2026-12-21, evidence: [P-001], reasons: T1 holds.}\n")

    take(dir, "create-section")
    expect(take(dir, "write-section").files).toEqual(["presentation/report.yaml", "presentation/text.md"])
    edit("presentation/report.yaml", (t) => t.replace('opening: ""', 'opening: "No sampled pair differed."').replace("blocks: []", "blocks: [{product: P-001, as: table}]"))

    const done = ask(dir).next
    expect(done.step).toBe("next-hypothesis")
    expect(done.ask).toContain("a paper or a poster")
    expect(done.action).toContain(`paperflow viewer ${dir}`)
    expect(JSON.parse(exec(["validate", dir, "--json", "--no-registry"]).out).issues.filter((i: { severity: string }) => i.severity === "error")).toEqual([])

    // A second loop starts like the first.
    runPrinted(ask(dir).next.commands[1]!)
    expect(ask(dir).next).toMatchObject({ step: "describe-hypothesis", hypothesis: "H-002" })
  })

  it("puts the errors before the next step", () => {
    const dir = copyFixture("e-ref-dangling")
    const { next, others } = ask(dir)
    expect(next.step).toBe("fix-errors")
    expect(next.issues?.map((i) => i.code)).toContain("E-REF")
    expect(others).toEqual([])
  })

  it("asks for a team before anything else", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "paperflow-next-")), "bare")
    expect(exec(["init", dir]).exit).toBe(EXIT.OK)
    expect(ask(dir).next).toMatchObject({ step: "create-team", files: ["TEAM.yaml"] })
  })

  it("asks to revise a frozen rule that does not list a new question", () => {
    const dir = copyFixture("valid-minimal")
    addInnovation(dir)
    expect(exec(["new", "question", dir, "--hypothesis", "H-001", "--title", "And y?", "--by", "alice"]).exit).toBe(EXIT.OK)
    take(dir, "declare-dataset")
    take(dir, "declare-product")
    expect(ask(dir).next).toMatchObject({ step: "revise-rule", hypothesis: "H-001" })
  })

  it("offers the existing datasets before a new one", () => {
    const dir = copyFixture("valid-minimal")
    addInnovation(dir)
    expect(exec(["new", "question", dir, "--hypothesis", "H-001", "--title", "And y?", "--by", "alice"]).exit).toBe(EXIT.OK)
    expect(ask(dir).next.action).toContain('link one of the existing datasets instead of creating one: D-001 "')
  })

  it("asks only whether to run a collection that is already recorded", () => {
    const dir = copyFixture("valid-minimal")
    const edit = (file: string, change: (text: string) => string) => writeFileSync(join(dir, file), change(readFileSync(join(dir, file), "utf8")))
    edit("data/D-001/manifest.json", () => JSON.stringify({ schema_version: "1.0", files: [], dir_sha256: sha256("") }))
    expect(ask(dir).next).toMatchObject({ step: "collect-data", ask: "How is the data obtained, and what is excluded?" })
    edit("data/D-001/dataset.yaml", (t) => t.replace("protocol: method.md,", "protocol: method.md, collect: tools/collect.sh,"))
    const { next } = ask(dir)
    expect(next).toMatchObject({ step: "collect-data", ask: "Run the collection now? It may cost compute time or money." })
    expect(next.action).toContain("tools/collect.sh")
  })

  it("gives the earliest hypothesis first, lists the others and can be limited to one", () => {
    const dir = copyFixture("valid-minimal")
    expect(exec(["new", "hypothesis", dir, "--title", "y is negative", "--by", "alice"]).exit).toBe(EXIT.OK)
    expect(ask(dir).next).toMatchObject({ step: "describe-hypothesis", hypothesis: "H-002" })
    expect(ask(dir, "--hypothesis", "H-001").next.step).toBe("done")
    expect(exec(["next", dir, "--hypothesis", "H-009"]).exit).toBe(EXIT.USAGE)
  })

  it("prints the step as text and gives the same output on every run", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "paperflow-next-")), "study")
    expect(exec(["init", dir, "--member", "alice"]).exit).toBe(EXIT.OK)
    const text = exec(["next", dir]).out
    expect(text).toContain("Next: create-hypothesis\n")
    expect(text).toContain(`  paperflow new hypothesis ${dir} --title "<short claim>" --by <member>\n`)
    expect(exec(["next", dir]).out).toBe(text)
  })

  it("sends a paper or poster folder to its own status", () => {
    const dir = mkdtempSync(join(tmpdir(), "paperflow-next-"))
    writeFileSync(join(dir, "PAPER.yaml"), "")
    const result = exec(["next", dir])
    expect(result.exit).toBe(EXIT.USAGE)
    expect(result.err).toContain("paperflow paper next")
  })
})

describe("paperflow paper next", () => {
  /** A finished study and an empty place for a paper next to it, both in one Git repository. */
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "paperflow-paper-next-"))
    cpSync(join(FIXTURES_DIR, "valid-minimal"), join(root, "study"), { recursive: true })
    const dir = join(root, "paper")
    const at = (file: string) => join(dir, file)
    const step = (): NextStep => {
      const result = exec(["paper", "next", dir, "--json"])
      expect(result.exit, result.err).toBe(EXIT.OK)
      return (JSON.parse(result.out) as { next: NextStep }).next
    }
    const takeStep = (name: string): NextStep => {
      const next = step()
      expect(next.step, JSON.stringify(next, null, 2)).toBe(name)
      for (const command of next.commands) runPrinted(command)
      return next
    }
    const edit = (file: string, change: (text: string) => string) => writeFileSync(at(file), change(readFileSync(at(file), "utf8")))
    return { root, dir, at, step, takeStep, edit }
  }

  /** Follows the steps from nothing to the first snapshot. */
  const toSnapshot = (p: ReturnType<typeof setup>) => {
    expect(p.takeStep("create-paper").ask).toContain("main claim")

    expect(p.takeStep("account-hypotheses").refs).toEqual(["s:H-001"])
    p.edit("scope.yaml", (t) => t.replace("selected: []", "selected: [{ref: s:H-001, role: result}]"))

    const roles = p.takeStep("sort-materials").refs!.map((ref) => `  - {ref: "${ref}", role: evidence}`)
    p.edit("materials.yaml", (t) => t.replace("items: []", `items:\n${roles.join("\n")}`))

    expect(p.takeStep("outline-paper").commands[1]).toContain("--from s:R-1")

    expect(p.takeStep("write-section").refs).toEqual(["PS-1"])
    p.edit("text.md", (t) => `${t}The sign of x is checked on one sample.\n`)

    gitInit(p.root)
    expect(p.takeStep("take-snapshot").ask).toBe("Is this the version to record?")
  }

  it("leads from an empty folder to an export index, then through a review comment to the next version", () => {
    const p = setup()
    toSnapshot(p)
    const out = join(p.root, "index.json")
    const exported = () => exec(["paper", "export", p.dir, "--out", out])

    expect(p.step()).toMatchObject({ step: "export-paper", commands: [`paperflow paper export ${p.dir} --out <file>`] })
    expect(exported().exit, exported().err).toBe(EXIT.OK)

    expect(exec(["paper", "new", "review", p.dir, "--on", "v1", "--label", "R1", "--gist", "Say what was not checked.", "--concern", "PS-1"]).exit).toBe(EXIT.OK)
    expect(p.takeStep("respond-review")).toMatchObject({ skill: "revise-paper", files: ["reviews/V-001.yaml"], refs: ["PS-1"] })
    p.edit("reviews/V-001.yaml", (t) => t.replace("disposition: pending", "disposition: addressed\nresponse: The text says it now.\nresponded_by: alice"))

    p.takeStep("open-revision")
    p.takeStep("plan-item")

    const work = p.step()
    expect(work).toMatchObject({ step: "do-item", commands: [`paperflow paper item A-1 ${p.dir} --change <ref> --status done`] })
    p.edit("text.md", (t) => `${t}\nNothing else was checked.\n`)
    runPrinted(work.commands[0]!.replace("<ref>", "PS-1"))

    commitAll(p.root, "revise")
    p.takeStep("take-snapshot")
    expect(p.step().step).toBe("export-paper")
    expect(exported().exit, exported().err).toBe(EXIT.OK)
  })

  it("asks why a study changed after the snapshot and records it before the next one", () => {
    const p = setup()
    toSnapshot(p)
    const report = join(p.root, "study/presentation/report.yaml")
    writeFileSync(report, readFileSync(report, "utf8").replace("One sentence.", "Another sentence."))

    expect(p.takeStep("open-revision").refs).toEqual(["PS-2", "s:R-1"])
    const why = p.takeStep("explain-change")
    expect(why.action).toContain("update PS-2")
    expect(why.commands[1]).toContain("paper item A-1")

    commitAll(p.root, "the study changed")
    p.takeStep("take-snapshot")
    expect(p.step().step).toBe("export-paper")
  })

  it("sends an error in a study back to the study", () => {
    const p = setup()
    toSnapshot(p)
    const file = join(p.root, "study/hypotheses/H-001.yaml")
    writeFileSync(file, readFileSync(file, "utf8").replace("status: supported", "status: maybe"))
    const next = p.step()
    expect(next.step).toBe("fix-errors")
    expect(next.commands).toContain(`paperflow next ${join(p.root, "study")}`)
  })

  it("tells a study folder and a paper folder apart", () => {
    const p = setup()
    toSnapshot(p)
    expect(exec(["paper", "next", join(p.root, "study")]).exit).toBe(EXIT.USAGE)
    expect(exec(["next", p.dir]).err).toContain("paperflow paper next")
    const text = exec(["paper", "next", p.dir]).out
    expect(text).toContain("Next: export-paper\n")
    expect(exec(["paper", "next", p.dir]).out).toBe(text)
  })
})

describe("paperflow poster next", () => {
  /** A finished study and an empty place for a poster next to it, both in one Git repository. */
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "paperflow-poster-next-"))
    cpSync(join(FIXTURES_DIR, "valid-minimal"), join(root, "study"), { recursive: true })
    const dir = join(root, "poster")
    const at = (file: string) => join(dir, file)
    const step = (): NextStep => {
      const result = exec(["poster", "next", dir, "--json"])
      expect(result.exit, result.err).toBe(EXIT.OK)
      return (JSON.parse(result.out) as { next: NextStep }).next
    }
    const takeStep = (name: string): NextStep => {
      const next = step()
      expect(next.step, JSON.stringify(next, null, 2)).toBe(name)
      for (const command of next.commands) runPrinted(command)
      return next
    }
    const panels = (...titles: string[]) => writeFileSync(at("panels.yaml"), `schema_version: "1.0"\npanels:\n${titles.join("\n")}\n`)
    return { root, dir, at, step, takeStep, panels }
  }

  const QUESTION = '  - {title: Question, blocks: [{text: "text.md#question"}]}'
  const RESULT = "  - {title: Result, blocks: [{hypotheses: [{ref: s:H-001, label: x is positive}]}, {product: s:P-001, as: table}]}"

  it("leads from an empty folder to an export index and on to the next version after the study changes", () => {
    const p = setup()
    expect(p.takeStep("create-poster").ask).toContain("the one message")
    expect(p.takeStep("choose-content").commands).toEqual([`paperflow status ${join(p.root, "study")}`])

    p.panels(QUESTION, "  - {title: Result, blocks: []}")
    writeFileSync(p.at("text.md"), "## question\n\n")
    expect(p.takeStep("fill-panel").reason).toBe('the panel "Result" shows nothing')

    p.panels(QUESTION, RESULT)
    expect(p.takeStep("write-text").refs).toEqual(["text.md#question"])
    writeFileSync(p.at("text.md"), "## question\n\nIs x positive?\n")

    gitInit(p.root)
    p.takeStep("take-snapshot")
    const out = join(p.root, "index.json")
    const exported = () => exec(["poster", "export", p.dir, "--out", out])
    expect(p.step()).toMatchObject({ step: "export-poster", commands: [`paperflow poster export ${p.dir} --out <file>`] })
    expect(exported().exit, exported().err).toBe(EXIT.OK)

    const hypothesis = join(p.root, "study/hypotheses/H-001.yaml")
    writeFileSync(hypothesis, readFileSync(hypothesis, "utf8").replace("This is not a proof.", "A sample is not a proof."))
    commitAll(p.root, "the study changed")
    expect(p.takeStep("take-snapshot").refs).toEqual(["s:H-001"])
    expect(p.step().step).toBe("export-poster")
    expect(exported().exit, exported().err).toBe(EXIT.OK)
  })

  it("sends a product that is not ok back to its study", () => {
    const p = setup()
    p.takeStep("create-poster")
    p.panels(RESULT)
    const envelope = join(p.root, "study/products/P-001/product.json")
    writeFileSync(envelope, readFileSync(envelope, "utf8").replace('"status": "ok"', '"status": "failed"').replace('"status_note": ""', '"status_note": "the run stopped"'))
    expect(p.step()).toMatchObject({ step: "settle-product", refs: ["s:P-001"], commands: [`paperflow next ${join(p.root, "study")}`] })
  })

  it("sends a paper or study folder to its own command", () => {
    const p = setup()
    expect(exec(["poster", "next", join(p.root, "study")]).exit).toBe(EXIT.USAGE)
    p.takeStep("create-poster")
    expect(exec(["next", p.dir]).err).toContain("paperflow poster next")
    expect(exec(["paper", "next", p.dir]).err).toContain("paperflow poster next")
    const text = exec(["poster", "next", p.dir]).out
    expect(text).toContain("Next: choose-content\n")
    expect(exec(["poster", "next", p.dir]).out).toBe(text)
  })
})
