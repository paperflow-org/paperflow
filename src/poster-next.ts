import type { CommandLine, NextStep } from "./next.ts"
import { fixErrors, studyFolder } from "./next.ts"
import { placedBlocks, posterText } from "./poster.ts"
import { posterChanges, type PosterValidation } from "./poster-validate.ts"
import { isResolved, resolveRef } from "./root.ts"

/** The one thing to do next on a poster, in the order of the write-poster Skill. It reads the records, judges nothing and writes nothing. */
export function posterNextStep(v: PosterValidation, pf: CommandLine, dir: string): NextStep {
  const { poster, issues } = v
  const step = (a: Pick<NextStep, "step" | "reason" | "action"> & Partial<NextStep>): NextStep => ({ commands: [], files: [], skill: "write-poster", ...a })

  const errors = issues.filter((i) => i.severity === "error")
  if (errors.length > 0) return step(fixErrors("poster", poster, errors, pf, dir))

  const panels = poster.panels?.data.panels ?? []
  if (placedBlocks(poster).length === 0)
    return step({
      step: "choose-content",
      reason: "no panel shows anything yet",
      action: "Ask who walks past and what one message they should take away, choose which hypotheses and results to show, then fill the panels",
      commands: [...poster.studies.values()].map((s) => `paperflow status ${studyFolder(dir, s.path)}`),
      files: ["panels.yaml", "text.md"],
      ask: "What is the event, the printed size and the one message, and which results go on the poster?",
    })

  const empty = panels.find((p) => p.blocks.length === 0)
  if (empty)
    return step({
      step: "fill-panel",
      reason: `the panel "${empty.title}" shows nothing`,
      action: "Add its blocks, or remove the panel",
      files: ["panels.yaml", "text.md"],
    })

  const unwritten = placedBlocks(poster).find(({ block }) => block.text !== undefined && (posterText(poster, block.text) ?? "").trim() === "")
  if (unwritten) {
    const text = unwritten.block.text!
    return step({
      step: "write-text",
      reason: `${text} is not written`,
      action: "Write the text under its heading, in few words, with every number as a cell reference",
      files: [text.split("#")[0]!],
      refs: [text],
    })
  }

  const product = issues.find((i) => i.code === "W-PRODUCT-NOT-OK")
  if (product) {
    const resolved = resolveRef(poster, product.id)
    return step({
      step: "settle-product",
      reason: product.message,
      action: "Rebuild it in its study, or take it off the poster. Only a partial product may stay, when `preliminary` in POSTER.yaml says what is preliminary",
      commands: isResolved(resolved) ? [`paperflow next ${studyFolder(dir, resolved.study.path)}`] : [],
      skill: "design-product",
      refs: [product.id],
    })
  }

  const latest = poster.snapshots.at(-1)
  const changed = posterChanges(poster)?.map((c) => c.id) ?? []
  if (!latest || changed.length > 0)
    return step({
      step: "take-snapshot",
      reason: latest ? `${changed.join(", ")} changed since ${latest.data.version}` : "there is no snapshot yet",
      action: `${latest ? "Read what changed and adjust the poster where it should follow. " : ""}Draw the poster and look at it, commit the poster and its studies, then take the snapshot: it commits its own file and tags it`,
      commands: [pf("poster snapshot")],
      ...(changed.length > 0 ? { refs: changed } : {}),
      ask: "Have you seen it drawn, and is this the version to record?",
    })

  const warnings = issues.length
  return step({
    step: "export-poster",
    reason: `the poster matches ${latest.data.version}${warnings > 0 ? `; ${warnings} warning${warnings === 1 ? " is" : "s are"} left to fix or accept` : ""}`,
    action: "Write the export index for the typesetting tool. For another event, make another poster folder so that the printed one stays reproducible",
    commands: [pf("poster export", "--out <file>")],
  })
}
