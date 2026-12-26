/**
 * Adopt the template (EP-006 N10/N11, BL-053): plan → confirmation → result with the log, and undo. The plan is
 * read-only (owner and local); applying and undoing run only on this computer (the server answers 403 otherwise).
 * Everything shown is project-relative and rendered as text.
 */
import { useEffect, useState } from "react";
import type { AdoptApplyResponse } from "@core/api";
import { ApiError, api, type AdoptPlanView } from "../api/client";
import { Modal } from "./Modal";

type Step =
  | { kind: "loading" }
  | { kind: "plan"; plan: AdoptPlanView }
  | { kind: "working"; plan: AdoptPlanView | null; what: string }
  | { kind: "done"; result: AdoptApplyResponse; undone: boolean }
  | { kind: "error"; message: string; details: string[]; plan: AdoptPlanView | null };

const errorOf = (e: unknown, plan: AdoptPlanView | null): Step => {
  const err = e as ApiError;
  const message = err.status === 403 ? "Applying or undoing the adoption is only available on the computer that runs Frameback." : err.message;
  return { kind: "error", message, details: err.details ?? [], plan };
};

export function AdoptDialog({ projectPath, onClose, onChanged }: { projectPath: string; onClose: () => void; onChanged: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [onlyClean, setOnlyClean] = useState(false);

  const load = () => {
    setStep({ kind: "loading" });
    api.adoptPlan(projectPath).then((plan) => setStep({ kind: "plan", plan }), (e) => setStep(errorOf(e, null)));
  };
  useEffect(load, [projectPath]);

  const apply = async (plan: AdoptPlanView) => {
    setStep({ kind: "working", plan, what: "Moving files…" });
    try {
      const result = await api.adoptApply({ path: projectPath, planHash: plan.planHash, onlyClean: plan.status === "partial" ? onlyClean : undefined });
      setStep({ kind: "done", result, undone: false });
      onChanged();
    } catch (e) {
      setStep(errorOf(e, plan));
    }
  };
  const undo = async (log: string) => {
    setStep({ kind: "working", plan: null, what: "Undoing…" });
    try {
      const result = await api.adoptUndo({ path: projectPath, log });
      setStep({ kind: "done", result, undone: true });
      onChanged();
    } catch (e) {
      setStep(errorOf(e, null));
    }
  };

  return (
    <Modal title="Adopt the project template" onClose={step.kind === "working" ? () => undefined : onClose} wide>
      <div className="adopt">
        {step.kind === "loading" && <p className="muted">Reading the project…</p>}
        {step.kind === "working" && <p className="muted" aria-live="polite">{step.what}</p>}
        {step.kind === "plan" && <PlanView plan={step.plan} onlyClean={onlyClean} setOnlyClean={setOnlyClean} onApply={() => apply(step.plan)} onUndo={undo} onClose={onClose} />}
        {step.kind === "done" && (
          <div aria-live="polite">
            <p className="banner success"><span>{step.undone ? `Undone: ${step.result.applied} step(s) reverted.` : `Done: ${step.result.applied} of ${step.result.ops} step(s) applied.`}</span></p>
            <p>Log: <code>{step.result.log}</code></p>
            {step.result.notes.map((n) => <p key={n} className="muted">{n}</p>)}
            <div className="adopt-actions">
              {!step.undone && <button className="btn" onClick={() => undo(step.result.log)}>Undo</button>}
              <button className="btn primary" onClick={onClose}>Close</button>
            </div>
          </div>
        )}
        {step.kind === "error" && (
          <div>
            <p className="banner warn"><span>{step.message}</span></p>
            {step.details.length > 0 && <ul className="adopt-list">{step.details.slice(0, 30).map((d) => <li key={d}>{d}</li>)}</ul>}
            <div className="adopt-actions">
              <button className="btn" onClick={load}>Plan again</button>
              <button className="btn primary" onClick={onClose}>Close</button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function PlanView({ plan, onlyClean, setOnlyClean, onApply, onUndo, onClose }: {
  plan: AdoptPlanView;
  onlyClean: boolean;
  setOnlyClean: (v: boolean) => void;
  onApply: () => void;
  onUndo: (log: string) => void;
  onClose: () => void;
}) {
  const s = plan.summary;
  const moves = plan.ops.filter((o) => o.op === "move");
  const unfinished = plan.logs.filter((l) => l.state !== "complete" && l.state !== "undone");
  const lastComplete = [...plan.logs].reverse().find((l) => l.state === "complete");
  const canApply = (plan.status === "ready" || (plan.status === "partial" && onlyClean)) && unfinished.length === 0;
  return (
    <div>
      {plan.status === "already_adopted" && <p className="banner success"><span>This project already uses the template.</span></p>}
      {plan.status === "blocked" && <p className="banner warn"><span>The plan is blocked; fix the conflicts below by hand first.</span></p>}
      {unfinished.length > 0 && (
        <p className="banner warn"><span>An earlier adoption did not finish ({unfinished[0].state}). Undo it (or resume it with the CLI) before planning a new one.</span></p>
      )}
      {(plan.status === "ready" || plan.status === "partial") && (
        <>
          <p>Frameback will only <strong>move</strong> files: nothing is renamed, deleted or overwritten, and every step is logged so it can be undone.</p>
          <p className="muted">{s.moves} move(s) · {s.mkdirs} folder(s) · {s.rewrites} review.json update(s) · {s.held} base(s) held back · {s.untouched} left as is</p>
          <details>
            <summary>What moves ({moves.length})</summary>
            <ul className="adopt-list">{moves.map((o) => <li key={o.from}><code>{o.from}</code> → <code>{o.to}</code></li>)}</ul>
          </details>
        </>
      )}
      {plan.conflicts.length > 0 && (
        <details open={plan.status !== "ready"}>
          <summary>Conflicts ({plan.conflicts.length})</summary>
          <ul className="adopt-list">{plan.conflicts.map((c) => <li key={`${c.path}|${c.code}`}><code>{c.path}</code>: {c.reason}</li>)}</ul>
        </details>
      )}
      {plan.warnings.length > 0 && (
        <details>
          <summary>Warnings ({plan.warnings.length})</summary>
          <ul className="adopt-list">{plan.warnings.map((w) => <li key={`${w.path}|${w.code}`}><code>{w.path}</code>: {w.message}</li>)}</ul>
        </details>
      )}
      {plan.status === "partial" && (
        <label className="adopt-check">
          <input type="checkbox" checked={onlyClean} onChange={(e) => setOnlyClean(e.target.checked)} /> Apply only the parts without conflicts
        </label>
      )}
      <div className="adopt-actions">
        {unfinished.length > 0 && <button className="btn" onClick={() => onUndo(unfinished[0].id)}>Undo the unfinished adoption</button>}
        {plan.status === "already_adopted" && lastComplete && <button className="btn" onClick={() => onUndo(lastComplete.id)}>Undo the adoption</button>}
        <button className="btn" onClick={onClose}>Cancel</button>
        {(plan.status === "ready" || plan.status === "partial") && <button className="btn primary" disabled={!canApply} onClick={onApply}>Apply this plan</button>}
      </div>
    </div>
  );
}
