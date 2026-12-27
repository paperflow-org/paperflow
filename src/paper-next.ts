import { isAbsolute, join } from "node:path"

import type { Issue } from "./issues.ts"
import type { CommandLine, NextStep } from "./next.ts"
import { activeSections, isResolved, openRevision, ownText, resolveRef } from "./paper.ts"
import { Comparison, currentState } from "./paper-revision.ts"
import type { PaperValidation } from "./paper-validate.ts"

// The one thing to do next on a paper, in the order of the write-paper and revise-paper Skills. Like `next` for a study, it reads the records, judges nothing and writes nothing.

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

type Action = Pick<NextStep, "step" | "reason" | "action"> & Partial<Omit<NextStep, "step" | "reason" | "action">>

export function paperNextStep(v: PaperValidation, pf: CommandLine, dir: string): NextStep {
  const { paper, issues } = v
  const step = (a: Action): NextStep => ({ commands: [], files: [], skill: "write-paper", ...a })
  const of = (code: string): Issue[] => issues.filter((i) => i.code === code)
  const idsOf = (code: string): string[] => [...new Set(of(code).map((i) => i.id))].sort(cmp)
  /** The folder of a study as a command takes it: PAPER.yaml gives it relative to the paper. */
  const studyDir = (path: string) => (isAbsolute(path) ? path : join(dir, path))

  const errors = issues.filter((i) => i.severity === "error")
  if (errors.length > 0) {
    const broken = [...paper.studies.values()].filter((s) => errors.some((e) => e.code === "E-STUDY" && e.id === s.alias))
    return step({
      step: "fix-errors",
      reason: `the paper has ${errors.length} error${errors.length === 1 ? "" : "s"}`,
      action: `Fix the errors before going on. Never loosen the truth to make one pass${broken.length > 0 ? ". An error in a study is fixed in that study, not in the paper" : ""}`,
      commands: [pf("paper validate"), ...broken.map((s) => `paperflow next ${studyDir(s.path)}`)],
      files: [...new Set(errors.map((i) => i.file))].sort(cmp),
      issues: errors,
    })
  }

  const unaccounted = idsOf("W-UNACCOUNTED")
  if (unaccounted.length > 0)
    return step({
      step: "account-hypotheses",
      reason: `${unaccounted.join(", ")} ${unaccounted.length === 1 ? "is" : "are"} neither selected nor excluded`,
      action: "List each hypothesis in scope.yaml: under `selected` with role `result` or `limitation`, or under `excluded` with a reason",
      files: ["scope.yaml"],
      refs: unaccounted,
      ask: "Which of these does the paper report, which are only limitations, and which are left out and why?",
    })

  const unsorted = idsOf("W-UNSORTED")
  if (unsorted.length > 0)
    return step({
      step: "sort-materials",
      reason: `${unsorted.length} object${unsorted.length === 1 ? " has" : "s have"} no role in the paper`,
      action: "Give each one a role in materials.yaml: claim, evidence, background, method, limits or dropped",
      files: ["materials.yaml"],
      refs: unsorted,
    })

  /** The report sections of a study that answer a hypothesis, as references. */
  const answering = (ref: string): string[] => {
    const h = resolveRef(paper, ref)
    if (!isResolved(h)) return []
    return h.study.validation.study.sections.filter((s) => s.section.status !== "retired" && s.section.answers.includes(h.ref.id)).map((s) => `${h.ref.alias}:${s.id}`)
  }
  const takeSection = (from: string) => pf("paper new section", `--title "<title>" --kind results --from ${from}`)

  const sections = activeSections(paper)
  if (sections.length === 0) {
    const results = (paper.scope?.data.selected ?? []).filter((s) => s.role === "result").map((s) => s.ref)
    return step({
      step: "outline-paper",
      reason: "the outline has no section",
      action: "Agree on the outline with the person, then add its sections: take a study's report section as it is for Results, and give the other sections their own text",
      commands: [pf("paper new section", '--title "Introduction" --kind introduction'), ...[...new Set(results.flatMap(answering))].sort(cmp).map(takeSection)],
      ask: "Is this the outline you want, and which other sections does it need?",
    })
  }

  const omitted = idsOf("W-HYPOTHESIS-OMITTED")[0]
  if (omitted !== undefined) {
    const [from] = answering(omitted)
    return step({
      step: "answer-hypothesis",
      reason: `${omitted} is in the scope but no section answers it`,
      action: from
        ? `Add a section that takes ${from}, or list ${omitted} under \`answers\` of a section with its own text`
        : `Add a section and list ${omitted} under its \`answers\` in outline.yaml`,
      commands: [from ? takeSection(from) : pf("paper new section", '--title "<title>" --kind results')],
      files: from ? [] : ["outline.yaml", "text.md"],
      refs: [omitted],
    })
  }

  const empty = sections.find((s) => s.from === undefined && (ownText(paper, s) ?? "").trim() === "")
  if (empty)
    return step({
      step: "write-section",
      reason: `${empty.id} "${empty.title}" is not written`,
      action: `Write the text of ${empty.id} under its heading, with every number as a cell reference and every source as a cite reference`,
      files: ["text.md"],
      refs: [empty.id],
    })

  const [product] = of("W-PRODUCT-NOT-OK")
  if (product) {
    const resolved = resolveRef(paper, product.id)
    return step({
      step: "settle-product",
      reason: product.message,
      action: "Rebuild it in its study. A change to the paper's text alone does not lift this: the export refuses a product that is not ok",
      commands: isResolved(resolved) ? [`paperflow next ${studyDir(resolved.study.path)}`] : [],
      skill: "design-product",
      refs: [product.id],
    })
  }

  const [override] = of("W-OVERRIDE-SOURCE-CHANGED")
  if (override)
    return step({
      step: "review-override",
      reason: override.message,
      action: "Read the report section as it is now, change the paper's text if it should follow, then record the new hash as overrides_sha256",
      files: ["outline.yaml", "text.md"],
      refs: [override.id],
      ask: "The replaced report section changed. Should the paper follow it?",
    })

  // ------------------------------------------------------- review and revision
  const pending = paper.reviews.filter((r) => r.data.disposition === "pending").sort((a, b) => cmp(a.data.id, b.data.id))
  const [comment] = pending
  if (comment)
    return step({
      step: "respond-review",
      reason: `${pending.length} comment${pending.length === 1 ? " has" : "s have"} no response; ${comment.data.id} (${comment.data.label}): ${comment.data.gist}`,
      action: `Check ${comment.data.id} against the records, then set \`disposition\`, \`response\` and \`responded_by\``,
      files: [comment.file],
      skill: "revise-paper",
      refs: comment.data.concerns,
      ask: "Is this comment addressed, partly addressed or declined, and what is the response? Do not decline it for them.",
    })

  const unplanned = idsOf("W-REVISION-UNPLANNED")
  const unlisted = idsOf("W-CHANGE-UNLISTED")
  const open = openRevision(paper)
  const latest = paper.snapshots.at(-1)

  if (latest && !open && (unplanned.length > 0 || unlisted.length > 0))
    return step({
      step: "open-revision",
      reason: unplanned.length > 0 ? `${unplanned.join(", ")} await${unplanned.length === 1 ? "s" : ""} a change` : `${unlisted.join(", ")} changed since ${latest.data.version}`,
      action: `Open the revision that records the work from ${latest.data.version} to the next version`,
      commands: [pf("paper new revision")],
      skill: "revise-paper",
      refs: unplanned.length > 0 ? unplanned : unlisted,
    })

  const [unanswered] = unplanned
  if (open && unanswered !== undefined)
    return step({
      step: "plan-item",
      reason: `no revision item answers ${unanswered}`,
      action: "Add an item for the work that answers it; comments that raise the same point share one item",
      commands: [pf("paper new item", `--comment ${unanswered} --reason "<why>" --visibility <public|internal>`)],
      skill: "revise-paper",
      refs: unplanned,
      ask: "May the reason be published (public) or is it for the team only (internal)?",
    })

  const item = open?.data.items.find((i) => i.status === "planned" || i.status === "in_progress")
  if (open && item)
    return step({
      step: "do-item",
      reason: `${item.id} is ${item.status.replace("_", " ")}: ${item.reason}`,
      action: "Make the change where it belongs (the study for evidence, the paper for wording), then list what it changed and mark the item done",
      commands: [pf(`paper item ${item.id}`, "--change <ref> --status done")],
      files: [open.file],
      skill: "revise-paper",
      refs: item.comments,
      ...(item.owner !== undefined ? { assignee: item.owner } : {}),
    })

  if (open && unlisted.length > 0) {
    const next = `A-${Math.max(0, ...open.data.items.map((i) => Number(i.id.slice(2)))) + 1}`
    const affected = [...new Set(of("W-PAPER-STALE").flatMap((i) => /affects (.+)$/.exec(i.message)?.[1]?.split(", ") ?? []))].sort(cmp)
    return step({
      step: "explain-change",
      reason: `${unlisted.join(", ")} changed since ${open.data.from} and no item gives a reason`,
      action: `Read what changed${affected.length > 0 ? `, update ${affected.join(", ")} where it should follow` : ""}, then record why it changed in an item`,
      commands: [pf("paper new item", '--reason "<why>" --visibility <public|internal>'), pf(`paper item ${next}`, `${unlisted.map((ref) => `--change ${ref}`).join(" ")} --status done`)],
      skill: "revise-paper",
      refs: unlisted,
      ask: "Why did this change, and may the reason be published (public) or not (internal)?",
    })
  }

  // ------------------------------------------------------- snapshot and export
  if (!latest || (open?.data.items.length ?? 0) > 0 || new Comparison(paper, latest.data, currentState(paper)).changes().length > 0)
    return step({
      step: "take-snapshot",
      reason: latest ? `the paper is not what ${latest.data.version} recorded` : "there is no snapshot yet",
      action: "Commit the paper and its studies, then take the snapshot: it commits its own file and tags it",
      commands: [pf("paper snapshot")],
      ask: "Is this the version to record?",
    })

  const reviewers = [...paper.studies.values()].some((s) => (s.validation?.study.team?.data.ai_reviewers.length ?? 0) > 0)
  const warnings = issues.filter((i) => i.severity === "warning").length
  return step({
    step: "export-paper",
    reason: `the paper matches ${latest.data.version} and nothing is pending${warnings > 0 ? `; ${warnings} warning${warnings === 1 ? " is" : "s are"} left to fix or accept` : ""}`,
    action: `Write the export index for the typesetting tool. Before it goes out it can still be reviewed: record a reviewer's comment with \`paperflow paper new review\`${reviewers ? ", or battle-test it with the team's AI reviewers (battle-test-paper Skill)" : ""}`,
    commands: [...(reviewers ? [pf("paper ai-review list")] : []), pf("paper export", "--out <file>")],
    ask: "Have it reviewed first, or export it now?",
  })
}
