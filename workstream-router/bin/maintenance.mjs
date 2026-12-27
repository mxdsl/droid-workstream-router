import { RestError, createRest } from './rest.mjs';
import {
  StateError, assertCurrentFormat, checkState, hasSweepWork, readUninstallMark, resolveStateDir,
  syncCodeVersion, withState,
} from './state.mjs';
import {
  MAX_DUE_RETRIES, filterUnblockedOutbox, finalizeBlockedOutbox,
  listDue, reportExitOf, scanOutbox, selectDue, takeHeldReports, takeHeldReportsLocked,
} from './delivery.mjs';
import { ModelError } from './models.mjs';
import {
  endClosedLeftovers, findMainCheckCandidates, inspectClosingWork, processClosingCompletion,
  processClosingWork, processMainChecks, readConfig,
} from './project.mjs';
import {
  clearCompletedMainReservation, findArchiveCheckCandidates, hasMissingHandoffOk,
  hasPendingMainCompletions, processArchiveChecks, processMainCompletions,
  processSuccessorHandoffs, takeArchiveHints, takeMainSwitchHints, takeSuccessorHandoffHints,
} from './handoff.mjs';
import {
  listDueSlots, needsRestart, processNotices, processRestarts,
  takeHeldSlotReports, takeHeldSlotReportsLocked,
} from './team.mjs';

export const TICK_BUDGET_MS = 20000;

export async function takeAllHeldLocked(sdir, ctx) {
  const uCtx = { ...ctx, cmd: 'uninstall', takeAll: true };
  const out = await takeHeldReportsLocked(sdir, uCtx);
  try {
    return [...out, ...await takeHeldSlotReportsLocked(sdir, uCtx)];
  } catch (err) {
    if (err && typeof err === 'object') err.reports = [...out, ...(err.reports ?? [])];
    throw err;
  }
}

export async function listDryDueItems(ctx, { cmd }) {
  const d = ctx.deps;
  const due = cmd === 'uninstall'
    ? await d.listDue(ctx, { cap: Infinity })
    : await d.listDue(ctx);
  const slotDue = await d.listDueSlots(ctx);
  return [...(Array.isArray(due) ? due : []), ...(Array.isArray(slotDue) ? slotDue : [])];
}

// The due pass every valid command makes first, and the whole work of a tick. A command first
// takes over what a tick held for it, each kind right before its own phase, so a failing seat
// phase cannot cost an outbox result. After the budget the seat phase does not start.
async function workDue(ctx, push) {
  if (!ctx.holdReports) push(await takeHeldReports(ctx));
  push(await ctx.deps.processDue(ctx));
  if (ctx.overBudget?.()) return;
  if (!ctx.holdReports) push(await takeHeldSlotReports(ctx));
  push(await ctx.deps.processDueSlots(ctx));
}

// Runs pre-command due work, flushes reports, clears completed main reservations, and emits hints.
export async function runPreCommandMaintenance(
  ctx,
  { cmd, ownId, parsed, onReport, onHint, onReportPartial, onFlushRest },
) {
  ctx = { ...ctx, cmd: cmd ?? ctx.cmd, ownId: ownId ?? ctx.ownId ?? '' };
  const d = ctx.deps;
  const dir = ctx.dir;
  const reports = [];
  const flushRest = (err) => {
    onReportPartial?.([...reports, ...(err?.reports ?? [])], err);
    reports.length = 0;
    onFlushRest?.(err);
  };
  if (cmd !== 'handoff abort') {
    try {
      const finalized = await finalizeBlockedOutbox(ctx);
      if (finalized.length) {
        if (!ctx.holdReports) reports.push(...finalized);
        ctx.outbox = await scanOutbox(dir, d);
      }
      if (cmd === 'uninstall') {
        let cur = await scanOutbox(dir, d);
        let due = selectDue(await filterUnblockedOutbox(dir, cur, d), d.now(), { checkProjectId: true });
        const dueAtStart = due.deadlines.length + due.firsts.length + due.retries.length;
        const maxPasses = Math.ceil(dueAtStart / MAX_DUE_RETRIES) + 1;
        let outboxRetriesUsed = 0;
        for (let p = 0; p < maxPasses && (due.deadlines.length || due.firsts.length || due.retries.length); p += 1) {
          const passCtx = { ...ctx, outbox: cur };
          try {
            const r1 = await d.processDue(passCtx);
            if (Array.isArray(r1)) reports.push(...r1);
          } catch (err) {
            if (err instanceof RestError) { flushRest(err); break; }
            throw err;
          } finally {
            if (typeof passCtx.outboxRetriesUsed === 'number') outboxRetriesUsed += passCtx.outboxRetriesUsed;
          }
          cur = await scanOutbox(dir, d);
          due = selectDue(await filterUnblockedOutbox(dir, cur, d), d.now(), { checkProjectId: true });
        }
        ctx.outboxRetriesUsed = outboxRetriesUsed;
        try {
          const r2 = await d.processDueSlots(ctx);
          if (Array.isArray(r2)) reports.push(...r2);
        } catch (err) {
          if (err instanceof RestError) flushRest(err);
          else throw err;
        }
      } else {
        await workDue(ctx, (r) => { if (Array.isArray(r)) reports.push(...r); });
      }
    } catch (err) {
      onReportPartial?.([...reports, ...(err?.reports ?? [])], err);
      throw err;
    }
  }
  let reportExit = 0;
  for (const r of reports) {
    onReport?.(r);
    const ex = reportExitOf(r, ctx.deps?.sentIsSuccess);
    if (typeof ex === 'number' && ex > reportExit) reportExit = ex;
  }
  await clearCompletedMainReservation(
    ctx,
    ownId,
    cmd === 'receive' && parsed?.kind === 'reply' && parsed.typ === 'ACK' ? parsed : null,
  );
  for (const h of await takeSuccessorHandoffHints(ctx, ownId)) onHint?.(h);
  for (const h of await takeArchiveHints(ctx, ownId)) onHint?.(h);
  for (const h of await takeMainSwitchHints(ctx, ownId)) onHint?.(h);
  return reportExit;
}

// One silent pass over what is due, the same pass every valid command makes first. The lock is
// tried once; no new REST call starts after the budget, a running one keeps its own timeout.
export async function runTick(argv, deps) {
  const d = { ...deps, out: () => {}, err: () => {}, lockWaitMs: 0, _wsrRun: { keepFile: null, swept: false } };
  try {
    const preDir = resolveStateDir(argv, d);
    await assertCurrentFormat(preDir, d);
    d.uninstallSeen = await readUninstallMark(preDir, d);
    const { dir, format, outbox } = await checkState(argv, d);
    const cfg = await readConfig(dir, d);
    await syncCodeVersion(argv, format, d, { interactive: false });
    const rest = createRest({ fetch: d.fetch, env: d.env, ...(d.restOptions ?? {}) });
    const budget = Number.isFinite(d.tickBudgetMs) ? d.tickBudgetMs : TICK_BUDGET_MS;
    const perfNow = typeof d.perfNow === 'function' ? d.perfNow : () => performance.now();
    const started = perfNow();
    const ctx = {
      argv, cmd: 'tick', opts: {}, dir, format, cfg, outbox, deps: d, rest, holdReports: true,
      overBudget: () => perfNow() - started >= budget,
    };
    const finalized = await finalizeBlockedOutbox(ctx, { silentBusy: true, includeInvalidProject: true });
    if (finalized.length) ctx.outbox = await scanOutbox(dir, d);
    // Outbox work goes first, so a broken project file does not keep it from being done.
    const due = (await listDue(ctx)).length || (await listDueSlots(ctx)).length;
    const mainComp = await hasPendingMainCompletions(ctx).catch(() => false);
    const succMissing = await hasMissingHandoffOk(ctx).catch(() => false);
    const restart = await needsRestart(ctx).catch(() => false);
    const mainCandidates = await findMainCheckCandidates(ctx).catch(() => []);
    const archiveCandidates = await findArchiveCheckCandidates(ctx).catch(() => []);
    const closingPlan = await inspectClosingWork(ctx).catch(
      () => ({ needsPrep: false, needsSend: false, needsComplete: false }),
    );
    if (!due && !mainComp && !succMissing && !restart && !mainCandidates.length && !archiveCandidates.length
      && !closingPlan.needsPrep && !closingPlan.needsSend && !closingPlan.needsComplete) {
      if (format && !d._wsrRun.swept && await hasSweepWork(dir, d)) {
        await withState(argv, d, () => {}, { ifExists: true }).catch(() => {});
      }
      return 0;
    }
    const reports = [];
    const push = (r) => { if (Array.isArray(r)) reports.push(...r); };
    // Closing is local work, so a REST failure (a missing key too) waits until that is done.
    let restErr = null;
    try {
      let dueWork = Boolean(due);
      if (mainComp && !ctx.overBudget()) {
        if (await processMainCompletions(ctx)) dueWork = true;
      }
      if (succMissing && !ctx.overBudget()) {
        rest.preflight();
        await processSuccessorHandoffs(ctx, push);
        ctx.outbox = await scanOutbox(dir, d);
      }
      if (restart && !ctx.overBudget()) {
        rest.preflight();
        await processNotices(ctx);
      }
      if (dueWork && !ctx.overBudget()) {
        rest.preflight();
        await workDue(ctx, push);
      }
      if (restart && !ctx.overBudget()) {
        rest.preflight();
        await processRestarts(ctx);
      }
      if (mainCandidates.length && !ctx.overBudget()) {
        rest.preflight();
        await processMainChecks(ctx, mainCandidates);
      }
      if (archiveCandidates.length && !ctx.overBudget()) {
        await processArchiveChecks(ctx, archiveCandidates);
      }
      await processClosingWork(ctx, push);
    } catch (err) {
      if (!(err instanceof RestError)) throw err;
      restErr = err;
    }
    await processClosingCompletion(ctx);
    if (restErr) {
      await endClosedLeftovers(ctx);
      throw restErr;
    }
    return reports.reduce((m, r) => (typeof r?.exit === 'number' && r.exit > m ? r.exit : m), 0);
  } catch (err) {
    return err instanceof StateError || err instanceof RestError || err instanceof ModelError ? err.exitCode : 1;
  }
}
