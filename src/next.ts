import { isAbsolute, join } from "node:path"

import { innovationGaps, innovationsOf, requiresInnovation } from "./innovation.ts"
import { nextId } from "./ids.ts"
import type { Issue } from "./issues.ts"
import { isRetired, linkTargets } from "./metamodel.ts"
import { stageView, type HypothesisStage, type Stage } from "./stage.ts"
import type { Hypothesis, Innovation, Question } from "./schema.ts"
import type { ReaderRoot } from "./root.ts"
import type { Loaded } from "./study.ts"
import type { Validation } from "./validate.ts"

/**
 * The one thing to do next. `status` says at which stage each hypothesis stands (`stage.ts`); this turns that stage into a single action with the commands to run.
 * Like the stage, it is read from the records only: it judges nothing about the research and writes nothing.
 */
export interface NextStep {
  /** A stable name of the action, such as `create-hypothesis` or `freeze-rule`. */
  step: string
  hypothesis?: string
  title?: string
  stage?: Stage
  /** Why this is the next thing to do. */
  reason: string
  action: string
  /** Commands to run, in order. `<...>` is to be filled in. */
  commands: string[]
  /** Files to edit by hand, relative to the study root. */
  files: string[]
  /** The Skill that explains how to do it. */
  skill: string
  /** Set when a person has to decide or supply something: ask this before going on. */
  ask?: string
  /** Who `PLAN.yaml` assigns this stage to, and the planned last day. */
  assignee?: string
  due?: string
  /** The objects, sections or comments the step is about. */
  refs?: string[]
  /** The errors to fix, for the step `fix-errors`. */
  issues?: Issue[]
}

/** Errors that only say the next step is not done yet; the step itself resolves them. */
const PART_OF_THE_FLOW = new Set(["E-NO-TEAM", "E-UNASSIGNED", "E-NO-INNOVATION", "E-EVIDENCE-RETIRED"])

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const blank = (text: string | undefined): boolean => (text ?? "").trim() === ""
const STAGES: Stage[] = ["innovation", "questions", "rule", "data", "products", "verdict", "report", "done"]

/** Writes a command line. The study folder follows the positional arguments and is left out when it is the current one. */
export type CommandLine = (positionals: string, options?: string) => string

export function commandLine(dir: string): CommandLine {
  const folder = dir === "." ? "" : ` ${/^[A-Za-z0-9_./-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", `'\\''`)}'`}`
  return (positionals, options) => `paperflow ${positionals}${folder}${options === undefined ? "" : ` ${options}`}`
}

/** The folder of a study as a command takes it: PAPER.yaml and POSTER.yaml give it relative to their own folder. */
export const studyFolder = (dir: string, path: string): string => (isAbsolute(path) ? path : join(dir, path))

/** The step `fix-errors` of a paper or a poster. */
export function fixErrors(noun: "paper" | "poster", reader: ReaderRoot, errors: Issue[], pf: CommandLine, dir: string) {
  const broken = [...reader.studies.values()].filter((s) => errors.some((e) => e.code === "E-STUDY" && e.id === s.alias))
  return {
    step: "fix-errors",
    reason: `the ${noun} has ${errors.length} error${errors.length === 1 ? "" : "s"}`,
    action: `Fix the errors before going on. Never loosen the truth to make one pass${broken.length > 0 ? `. An error in a study is fixed in that study, not in the ${noun}` : ""}`,
    commands: [pf(`${noun} validate`), ...broken.map((s) => `paperflow next ${studyFolder(dir, s.path)}`)],
    files: [...new Set(errors.map((i) => i.file))].sort(cmp),
    issues: errors,
  }
}

type Action = Pick<NextStep, "step" | "action"> & Partial<Pick<NextStep, "reason" | "commands" | "files" | "skill" | "ask">>

/**
 * The next step of the study, and the next step of every other unfinished hypothesis (`others`).
 * The hypothesis at the earliest stage comes first, as in `status`; `only` restricts the answer to one hypothesis.
 */
export function nextSteps(result: Validation, pf: CommandLine, only?: string): { next: NextStep; others: NextStep[] } {
  const { study } = result
  const global = (stepOf: Action & { reason: string }): { next: NextStep; others: NextStep[] } => ({ next: { commands: [], files: [], skill: "guide-study", ...stepOf }, others: [] })

  if (study.config && study.teamFile === undefined && study.config.data.team === undefined)
    return global({
      step: "create-team",
      reason: "the study has no team, and every record names a team member",
      action: "Add TEAM.yaml with the members who work on the study, or name a shared team file with `team:` in STUDY.yaml",
      files: ["TEAM.yaml"],
      ask: "Who works on this study?",
    })

  const view = stageView(study, new Set(result.stale.map((s) => s.id)))
  const active = study.questions.filter((q) => !isRetired("question", q))
  // A question added after the freeze is an E-RULE-TEST error that the step `revise-rule` resolves.
  const outdated = new Set(
    study.hypotheses
      .filter((h) => h.data.decision_rule?.frozen_sha256 !== undefined && active.some((q) => q.data.hypothesis === h.id && !h.data.decision_rule!.questions.includes(q.id)))
      .map((h) => h.id),
  )
  const errors = result.issues.filter((i) => i.severity === "error" && !PART_OF_THE_FLOW.has(i.code) && !(i.code === "E-RULE-TEST" && outdated.has(i.id)))
  if (errors.length > 0)
    return {
      next: {
        step: "fix-errors",
        reason: `the study has ${errors.length} error${errors.length === 1 ? "" : "s"}`,
        action: "Fix the errors before going on. Never loosen the truth to make one pass",
        commands: [pf("validate")],
        files: [...new Set(errors.map((i) => i.file))].sort(cmp),
        skill: "guide-study",
        issues: errors,
      },
      others: [],
    }

  if (view.hypotheses.length === 0)
    return global({
      step: "create-hypothesis",
      reason: "the study has no active hypothesis",
      action: `Ask for a claim that data could contradict, then create ${nextId(study, "hypothesis")} and write its statement and prediction`,
      commands: [pf("new hypothesis", '--title "<short claim>" --by <member>')],
      skill: "draft-hypothesis",
      ask: "What do you want to test? Do not invent the hypothesis for them.",
    })

  /** The action for one hypothesis at its stage: the first thing inside that stage that is missing. */
  const actionOf = (at: HypothesisStage): Action => {
    const h = study.hypotheses.find((x) => x.id === at.id) as Loaded<Hypothesis>
    const questions = active.filter((q) => q.data.hypothesis === h.id)

    const describe = (): Action | undefined => {
      if (h.data.decision_rule?.frozen_sha256 !== undefined || (!blank(h.data.statement) && !blank(h.data.prediction))) return undefined
      return {
        step: "describe-hypothesis",
        reason: "the hypothesis has no statement or no prediction",
        action: "Write `statement` (the claim) and `prediction` (what the data looks like if it is true)",
        files: [h.file],
        skill: "draft-hypothesis",
        ask: "Read the claim and the prediction back: is this what you mean?",
      }
    }

    const declareDataset = (q: Loaded<Question>): Action => {
      const id = nextId(study, "dataset")
      // Data collected for another question may already be what this one needs.
      const existing = study.datasets.filter((d) => !isRetired("dataset", d))
      const listed = existing.map((d) => `${d.id} "${d.data.title}"${active.some((x) => x.data.data_needs.includes(d.id)) ? "" : " (no question uses it)"}`)
      return {
        step: "declare-dataset",
        reason: `no dataset is declared for ${q.id}`,
        action: `Declare the data ${q.id} needs${listed.length > 0 ? `, or link one of the existing datasets instead of creating one: ${listed.join(", ")}` : ""}`,
        commands: [pf("new dataset", '--title "<what it holds>"'), pf(`link ${q.id} ${id}`)],
        skill: "design-product",
      }
    }

    /** Placeholders the decision rule needs: data for every question, a product that answers it and is expected by the hypothesis. */
    const placeholders = (): Action | undefined => {
      const undeclared = questions.find((q) => q.data.data_needs.length === 0)
      if (undeclared) return declareDataset(undeclared)

      const unanswered = questions.find((q) => !study.products.some((p) => linkTargets("product", "answers", p).includes(q.id)))
      if (unanswered || h.data.expects.length === 0) {
        const existing = unanswered ? undefined : study.products.find((p) => questions.some((q) => linkTargets("product", "answers", p).includes(q.id)))
        if (existing)
          return {
            step: "expect-product",
            reason: `the hypothesis does not expect ${existing.id}, which answers its questions`,
            action: `Record that ${h.id} expects ${existing.id}`,
            commands: [pf(`link ${h.id} ${existing.id}`)],
            skill: "draft-hypothesis",
          }
        const q = unanswered ?? questions[0]!
        const id = nextId(study, "product")
        return {
          step: "declare-product",
          reason: unanswered ? `no product answers ${q.id}` : "no product is expected",
          action: `Declare the product that answers ${q.id} and design its columns: the decision rule tests them`,
          commands: [pf("new product", "--kind <stat|table|chart|matrix|text>"), ...[q.id, ...q.data.data_needs, h.id].map((to) => pf(`link ${id} ${to}`)), pf(`link ${h.id} ${id}`)],
          skill: "design-product",
        }
      }
      return undefined
    }

    switch (at.stage) {
      case "innovation": {
        const described = describe()
        if (described) return described
        const found = innovationsOf(study, h.id)
        if (found.length === 0) {
          const id = nextId(study, "innovation")
          return {
            step: "create-innovation",
            action: "Search for the same or similar results, register the closest work, then record what is new as an innovation",
            commands: [
              pf("new source", '--type <type> --title "<title>"'),
              pf("new innovation", `--hypothesis ${h.id} --title "<what is new>" --type <advance|new> --by <member>`),
              pf(`link ${id} ${nextId(study, "source")}`, '--done "<what it did>" --difference "<what this does beyond it>"'),
            ],
            skill: "survey-innovation",
          }
        }
        const isDone = (i: Innovation) => i.assessment?.result === "done"
        if (found.every((i) => isDone(i.data)))
          return {
            step: "resolve-done-innovation",
            action: "Tell the person what has been done, with the source. They choose: sharpen the hypothesis and record a new innovation, retire it, or waive the innovation. Never waive on your own",
            commands: [
              pf("new innovation", `--hypothesis ${h.id} --title "<what is new>" --type <advance|new> --by <member>`),
              pf(`retire ${h.id}`),
              pf(`waive ${h.id}`, '--by <member> --reason "<reason>"'),
            ],
            skill: "survey-innovation",
            ask: "The work has been done already. Sharpen the hypothesis, retire it, or go ahead anyway?",
          }
        // The one closest to being established.
        const [best] = found.filter((i) => !isDone(i.data)).sort((a, b) => innovationGaps(a.data).length - innovationGaps(b.data).length || cmp(a.id, b.id))
        const gaps = innovationGaps(best!.data)
        const onlyJudgment = gaps.length === 1 && !best!.data.assessment
        return {
          step: onlyJudgment ? "assess-innovation" : "establish-innovation",
          reason: `${best!.id} is not established: ${gaps.join("; ")}`,
          action: onlyJudgment
            ? `Show the closest work, what it did and what it leaves open, and record the person's judgment in \`assessment\` of ${best!.id}`
            : `Complete what is missing in ${best!.id}`,
          files: [best!.file],
          skill: "survey-innovation",
          ...(best!.data.assessment?.result === "unclear" || !best!.data.assessment ? { ask: "Has this been done already?" } : {}),
        }
      }

      case "questions":
        return (
          describe() ?? {
            step: "create-question",
            action: "Propose how to split the claim into questions that can be studied separately, agree on it with the person, then record one question per command",
            commands: [pf("new question", `--hypothesis ${h.id} --title "<short title>" --question "<the question>" --approach "<how it is studied>" --by <member>`)],
            skill: "draft-questions",
            ask: "Is this the right split into questions?",
          }
        )

      case "rule": {
        const rule = h.data.decision_rule
        const missing = placeholders()
        if (missing) return missing
        const counter = h.data.basis.some((b) => b.role === "counterexample" || b.role === "baseline")
          ? ""
          : ". `basis` has no counterexample or baseline source: link one, or tell the person there is none"
        if (!rule)
          return {
            step: "write-rule",
            action: `Write \`decision_rule\` with tests, \`support_if\`, \`refute_if\` and a \`changes\` entry, before any data is collected${counter}`,
            files: [h.file],
            skill: "draft-hypothesis",
            ask: "Read the rule back in plain words: do you approve these thresholds?",
          }
        const freeze = pf(`freeze ${h.id}`, "--by <member>")
        if (rule.frozen_sha256 === undefined)
          return {
            step: "freeze-rule",
            action: `Freeze the approved rule${counter}`,
            commands: [freeze],
            skill: "draft-hypothesis",
            ask: "Do you approve the rule as written, and who is recorded as `frozen_by`?",
          }
        return {
          step: "revise-rule",
          action: "Add the question to `decision_rule.questions` with its tests, raise `version`, add a `changes` entry for it and freeze again",
          commands: [freeze],
          files: [h.file],
          skill: "draft-hypothesis",
          ask: "The frozen rule changes. Do you approve the change?",
        }
      }

      case "data": {
        const undeclared = questions.find((q) => q.data.data_needs.length === 0)
        if (undeclared) return declareDataset(undeclared)
        const [empty] = [...new Set(questions.flatMap((q) => q.data.data_needs))].sort(cmp).filter((id) => (study.datasets.find((d) => d.id === id)?.manifest?.files.length ?? 0) === 0)
        const dataset = study.datasets.find((d) => d.id === empty)!
        const collect = dataset.data.method?.collect?.trim()
        const into = `into ${dataset.dir}/raw and ${dataset.dir}/derived`
        return {
          step: "collect-data",
          action: collect
            ? `Collect the data of ${dataset.id} ${into} as recorded (\`method.collect\`: ${collect}), then write the manifest`
            : `Collect or derive the data of ${dataset.id} ${into}, describe the method, then write the manifest`,
          commands: [pf(`manifest ${dataset.id}`)],
          files: [dataset.file, `${dataset.dir}/method.md`],
          skill: "design-product",
          ask: collect ? "Run the collection now? It may cost compute time or money." : "How is the data obtained, and what is excluded?",
        }
      }

      case "products": {
        const missing = placeholders()
        if (missing) return missing
        const stale = new Map(result.stale.map((s) => [s.id, s.reason]))
        const product = [...h.data.expects]
          .sort(cmp)
          .map((id) => study.products.find((p) => p.id === id)!)
          .find((p) => p.envelope?.data.status !== "ok" || stale.has(p.id))!
        const seal = pf(`seal ${product.id}`)
        const envelope = `products/${product.id}/product.json`
        if (!product.envelope)
          return {
            step: "build-product",
            reason: `${product.id} is not built`,
            action: `Build ${product.id} with the study's own tools, record its envelope with honest limits, then seal it`,
            commands: [seal],
            files: [envelope],
            skill: "design-product",
          }
        if (stale.has(product.id))
          return {
            step: "rebuild-product",
            reason: `${product.id} is stale: ${stale.get(product.id)}`,
            action: `Rebuild ${product.id} from the current data and rules, then seal it`,
            commands: [seal],
            files: [envelope],
            skill: "design-product",
          }
        return {
          step: "complete-product",
          reason: `${product.id} is ${product.envelope.data.status}: ${product.envelope.data.status_note}`,
          action: `Complete ${product.id} and set its status to ok, or ask the person to accept the partial result`,
          commands: [seal],
          files: [envelope],
          skill: "design-product",
          ask: "Finish the product, or accept it as it is?",
        }
      }

      case "verdict":
        return {
          step: "judge-hypothesis",
          action: "Compare the values with the frozen rule exactly as registered and record `verdict`",
          files: [h.file],
          skill: "judge-hypothesis",
          ask: "Show the tests and values: do you confirm the verdict, and who is recorded as `judged_by`?",
        }

      case "report": {
        const answering = study.sections.filter((s) => s.section.status !== "retired" && s.section.answers.includes(h.id))
        if (answering.length === 0) {
          const id = nextId(study, "section")
          return {
            step: "create-section",
            action: "Create the report section that answers the hypothesis",
            commands: [pf("new section", '--title "<title>"'), pf(`link ${id} ${h.id}`), ...[...h.data.expects].sort(cmp).map((p) => pf(`link ${id} ${p}`))],
            skill: "write-section",
          }
        }
        return {
          step: "write-section",
          action: `Write ${answering.map((s) => s.id).join(", ")}: an opening and blocks, with every number as a cell reference`,
          files: ["presentation/report.yaml", "presentation/text.md"],
          skill: "write-section",
          ask: "Read the prose: do you approve its claims?",
        }
      }

      case "done":
        return { step: "done", action: `Nothing is left to do for ${h.id}`, skill: "guide-study" }
    }
  }

  const stepOf = (at: HypothesisStage): NextStep => {
    const action = actionOf(at)
    const commands = action.commands ?? []
    // A current stage nobody owns is E-UNASSIGNED, so it is assigned before the work starts. A study that does not require innovations needs no owner for that stage.
    const unassigned = at.stage !== "done" && at.assignee === undefined && study.teamFile !== undefined && !(at.stage === "innovation" && !requiresInnovation(study))
    return {
      step: action.step,
      hypothesis: at.id,
      title: at.title,
      stage: at.stage,
      reason: action.reason ?? at.reason,
      action: action.action,
      commands: unassigned ? [pf(`assign ${at.id} ${at.stage}`, "--to <member>"), ...commands] : commands,
      files: action.files ?? [],
      skill: action.skill ?? at.skill,
      ...(action.ask !== undefined ? { ask: action.ask } : {}),
      ...(at.assignee !== undefined ? { assignee: at.assignee } : {}),
      ...(at.due !== undefined ? { due: at.due } : {}),
    }
  }

  if (only !== undefined) return { next: stepOf(view.hypotheses.find((h) => h.id === only)!), others: [] }

  const open = view.hypotheses.filter((h) => h.stage !== "done").sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || cmp(a.id, b.id))
  if (open.length === 0) {
    const warnings = result.issues.filter((i) => i.severity === "warning").length
    return global({
      step: "next-hypothesis",
      reason: `every hypothesis has a verdict and a written report section${warnings > 0 ? `; ${warnings} warning${warnings === 1 ? " is" : "s are"} left to fix or accept` : ""}`,
      action: `Show the result (\`${pf("readme", "--out-dir <dir>")}\`, or give the person \`${pf("viewer")}\` to read it). Then ask what comes next: a paper (write-paper Skill), a poster (write-poster Skill) or a new hypothesis that the result suggests. Stop when there is nothing`,
      commands: [pf("status"), pf("new hypothesis", '--title "<short claim>" --by <member>')],
      ask: "What now: a paper or a poster of this result, another hypothesis to test, or stop here?",
    })
  }
  const [next, ...others] = open.map(stepOf)
  return { next: next!, others }
}
