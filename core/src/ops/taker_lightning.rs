//! Wallet routed Lightning swaps (`Taker::lightning_swap_routed`), live progress,
//! sealed report history, and pending Lightning swap recovery.

use std::{
    cell::RefCell,
    rc::Rc,
    sync::{atomic::Ordering, Arc},
};

use openswap::bitcoin::Amount;
use openswap::taker::{error::TakerError, lightning_swap::LnRoutedSwapParams, Taker};

use crate::error::{AppError, ErrorCode};
use crate::events::AppEvent;
use crate::ops::taker_journal::{lightning_reports, now_secs, save_lightning_report};
use crate::security::operation::{SensitiveOperation, SensitiveOperationGuard};
use crate::state::{try_lock_taker, AppState, TakerInstance};
use crate::types::{
    LightningSwapPhaseDto, LightningSwapProgressDto, LightningSwapReportDto, LightningSwapRequest,
    PendingLightningSwapDto,
};

fn advance_phase(progress: &mut LightningSwapProgressDto, next: LightningSwapPhaseDto) {
    if next > progress.phase {
        progress.phase = next;
    }
}

/// Folds `openswap::taker::lightning_swap` log lines emitted on the swap thread into live
/// progress. Stages only move forward so a changed log line leaves progress behind, never wrong.
fn observe_log_line(progress: &mut LightningSwapProgressDto, line: &str) {
    if let Some(rest) = line.strip_prefix("HTLC funding broadcast: ") {
        if let Some(outpoint) = rest.split(", waiting for ").next() {
            if !outpoint.is_empty() {
                progress.funding_outpoint = Some(outpoint.trim().to_string());
            }
        }
        advance_phase(progress, LightningSwapPhaseDto::Funding);
        return;
    }
    if let Some(rest) = line.strip_prefix("routed swap ") {
        if let Some((swap_id, after)) = rest.split_once(": hop 1 funded at ") {
            progress.swap_id = Some(swap_id.trim().to_string());
            let outpoint = after.trim();
            if !outpoint.is_empty() {
                progress.funding_outpoint = Some(outpoint.to_string());
            }
            advance_phase(progress, LightningSwapPhaseDto::Routing);
        } else if let Some((swap_id, after)) = rest.split_once(": hop 2 claimed in ") {
            progress.swap_id = Some(swap_id.trim().to_string());
            let txid = after.trim();
            if !txid.is_empty() {
                progress.claim_txid = Some(txid.to_string());
            }
            advance_phase(progress, LightningSwapPhaseDto::Claiming);
        }
    }
}

/// Runs a two-router Lightning swap (`Taker::lightning_swap_routed`) on a dedicated OS thread.
/// Progress is polled via `get_lightning_swap_progress`; completion fires `ln-swap://finished`
/// or `ln-swap://failed`.
pub async fn start_lightning_routed_swap(
    state: &Arc<AppState>,
    instance: &Arc<TakerInstance>,
    request: LightningSwapRequest,
) -> Result<(), AppError> {
    let _operation = SensitiveOperationGuard::acquire(
        &state.sensitive_operation_active,
        SensitiveOperation::StartSwap,
    )?;

    if request.amount_sats == 0 {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            "Enter a swap amount greater than 0 sats.",
        ));
    }
    if !matches!(request.min_confirmations, 1 | 2 | 3 | 6) {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            "Choose 1, 2, 3 or 6 confirmations.",
        ));
    }
    let first = request.first_router.trim();
    let second = request.second_router.trim();
    if first.is_empty() || second.is_empty() || first.eq_ignore_ascii_case(second) {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            "Choose two different routers for a routed Lightning swap.",
        ));
    }
    let first_router = Some(first.to_owned());
    let second_router = Some(second.to_owned());

    if instance.swap_running() {
        return Err(AppError::swap_in_progress());
    }

    let (_, chain) = crate::ops::chain_backend::preflight_active(instance).await?;
    // OpenSwap #1298: a recorded but unsent claim can reveal the preimage too late.
    if !matches!(chain.as_deref(), Some("regtest" | "signet")) {
        return Err(AppError::new(ErrorCode::InvalidInput, "Routed Lightning swaps are limited to regtest and signet until claim recovery is safe."));
    }

    let started_at = now_secs();
    let initial = LightningSwapProgressDto {
        swap_id: None,
        phase: LightningSwapPhaseDto::Negotiating,
        amount_sats: request.amount_sats,
        first_router: first_router.clone(),
        second_router: second_router.clone(),
        min_confirmations: request.min_confirmations,
        funding_outpoint: None,
        claim_txid: None,
        error: None,
        report: None,
        started_at,
    };
    let (ready, started) = tokio::sync::oneshot::channel();

    let params = LnRoutedSwapParams {
        amount: Amount::from_sat(request.amount_sats),
        first_maker: first_router,
        second_maker: second_router,
        locktime: None,
        min_confirmations: request.min_confirmations,
    };

    let swap_state = Arc::clone(state);
    let swap_instance = Arc::clone(instance);
    std::thread::spawn(move || {
        let data_dir = swap_instance.data_dir.clone();
        let _log = crate::logging::wallet_scope(data_dir.clone());
        let mut guard = match try_lock_taker(&swap_instance.taker) {
            Ok(guard) => guard,
            Err(e) => {
                let _ = ready.send(Err(e));
                return;
            }
        };
        let Some(taker) = guard.as_mut() else {
            let _ = ready.send(Err(AppError::not_initialized()));
            return;
        };
        let check = (|| {
            if swap_instance.swap_running() {
                return Err(AppError::swap_in_progress());
            }
            if !taker.list_lightning_swaps()?.is_empty() {
                return Err(AppError::new(
                    ErrorCode::InvalidInput,
                    "Finish Lightning recovery before starting another routed swap.",
                ));
            }
            *swap_instance.active_ln_swap.lock()? = Some(initial);
            Ok(())
        })();
        if let Err(e) = check {
            let _ = ready.send(Err(e));
            return;
        }
        if ready.send(Ok(())).is_err() {
            if let Ok(mut p) = swap_instance.active_ln_swap.lock() {
                *p = None;
            }
            drop(guard);
            super::taker_wallet::release_if_unused(&swap_state, &data_dir);
            return;
        }
        let (recovery_watch, outcomes) = watch_recovery();
        let watched_instance = Arc::clone(&swap_instance);
        let watch = crate::logging::watch_thread_logs(move |target, line| {
            if target != "openswap::taker::lightning_swap" {
                return;
            }
            if let Ok(mut guard) = watched_instance.active_ln_swap.lock() {
                if let Some(progress) = guard.as_mut() {
                    observe_log_line(progress, line);
                }
            }
        });

        let result = taker.lightning_swap_routed(params);
        drop(watch);
        drop(recovery_watch);
        let records = taker.list_lightning_swaps();
        let pending = records.as_ref().map_or(true, |r| !r.is_empty());
        if pending {
            schedule_recovery(&swap_state, &swap_instance);
        }
        let funding = records
            .as_ref()
            .ok()
            .and_then(|rows| rows.iter().find(|r| r.swap_id.ends_with("-in")))
            .and_then(|r| r.funding_outpoint.clone());
        let outcomes = outcomes.take();
        drop(guard);
        let completed_at = now_secs();
        let duration_seconds = completed_at.saturating_sub(started_at);
        let wallet = swap_instance.data_dir.as_path();

        let result = result
            .map_err(|e| {
                let progress = get_lightning_swap_progress(&swap_instance).ok().flatten();
                let err = swap_error(e, progress.as_ref(), funding.clone(), records.is_err());
                if err.code == ErrorCode::ContractsBroadcasted {
                    if let Some(p) = progress.as_ref() {
                        if let Some(swap_id) = p.swap_id.clone() {
                            let pending_report = LightningSwapReportDto {
                                pending: true,
                                swap_id,
                                first_router: p.first_router.clone().unwrap_or_default(),
                                second_router: p.second_router.clone().unwrap_or_default(),
                                sent_sats: p.amount_sats,
                                received_sats: p.amount_sats,
                                first_fee_sats: 0,
                                second_fee_sats: 0,
                                funding_outpoint: funding
                                    .clone()
                                    .or_else(|| p.funding_outpoint.clone())
                                    .unwrap_or_default(),
                                claim_txid: p.claim_txid.clone().unwrap_or_default(),
                                min_confirmations: request.min_confirmations,
                                duration_seconds,
                                completed_at,
                            };
                            if let Err(save_err) = save_lightning_report(
                                wallet,
                                &swap_instance.journal_key,
                                &pending_report,
                            ) {
                                log::warn!(
                                    "could not save pending Lightning swap report: {}",
                                    save_err.message
                                );
                            }
                        }
                    }
                }
                err
            })
            .map(|raw| {
                // A timed-out wait can settle during the crate's final recovery pass.
                let recovered = outcomes
                    .iter()
                    .filter_map(|s| confirmed_claim(s))
                    .find(|(id, _)| *id == raw.swap_id);
                let unresolved = pending
                    || outcomes
                        .iter()
                        .any(|s| s.starts_with(&format!("{}-out:", raw.swap_id)));
                let report = LightningSwapReportDto {
                    pending: unresolved && recovered.is_none(),
                    swap_id: raw.swap_id,
                    first_router: raw.first_maker,
                    second_router: raw.second_maker,
                    sent_sats: raw.sent.to_sat(),
                    received_sats: raw.received.to_sat(),
                    first_fee_sats: raw.first_fee.to_sat(),
                    second_fee_sats: raw.second_fee.to_sat(),
                    funding_outpoint: raw.funding_outpoint.to_string(),
                    claim_txid: recovered
                        .map_or_else(|| raw.claim_txid.to_string(), |(_, txid)| txid),
                    min_confirmations: request.min_confirmations,
                    duration_seconds,
                    completed_at,
                };
                if let Err(e) = save_lightning_report(wallet, &swap_instance.journal_key, &report) {
                    log::warn!("could not save Lightning swap report: {}", e.message);
                }
                report
            });

        let mut progress = swap_instance
            .active_ln_swap
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let event = match result {
            Ok(report) => {
                if let Some(p) = progress.as_mut() {
                    p.swap_id = Some(report.swap_id.clone());
                    p.first_router = Some(report.first_router.clone());
                    p.second_router = Some(report.second_router.clone());
                    p.funding_outpoint = Some(report.funding_outpoint.clone());
                    p.claim_txid = Some(report.claim_txid.clone());
                }
                if report.pending {
                    AppEvent::LnSwapFailed(AppError::new(ErrorCode::ContractsBroadcasted, "Settlement is unconfirmed. Do not retry. Keep Portal open for automatic Lightning recovery."))
                } else {
                    let event = AppEvent::LnSwapFinished(report.swap_id.clone());
                    if let Some(p) = progress.as_mut() {
                        p.phase = LightningSwapPhaseDto::Finished;
                        p.report = Some(report);
                    }
                    event
                }
            }
            Err(err) => AppEvent::LnSwapFailed(err),
        };
        if let (Some(p), AppEvent::LnSwapFailed(err)) = (progress.as_mut(), &event) {
            if funding.is_some() {
                p.funding_outpoint = funding;
            }
            p.phase = LightningSwapPhaseDto::Failed;
            p.error = Some(err.message.clone());
        }
        drop(progress);
        swap_state.events.publish_for(wallet, event);
        crate::ops::taker_wallet::release_if_unused(&swap_state, wallet);
    });

    started.await.map_err(AppError::internal)?
}

fn swap_error(
    error: TakerError,
    progress: Option<&LightningSwapProgressDto>,
    funding: Option<String>,
    records_unavailable: bool,
) -> AppError {
    if funding.is_none()
        && !records_unavailable
        && !progress.is_some_and(|p| p.phase >= LightningSwapPhaseDto::Funding)
    {
        return AppError::from(error);
    }
    let outpoint = funding.or_else(|| progress.and_then(|p| p.funding_outpoint.clone()));
    let mut err = AppError::new(ErrorCode::ContractsBroadcasted, "Funds may already be committed. Do not retry. Keep Portal running so recovery can settle the swap or refund it after the locktime.");
    err.details = Some(serde_json::json!({"fundingOutpoint": outpoint}));
    err
}

pub fn get_lightning_swap_progress(
    instance: &TakerInstance,
) -> Result<Option<LightningSwapProgressDto>, AppError> {
    Ok(instance.active_ln_swap.lock()?.clone())
}

pub fn clear_lightning_swap_progress(instance: &TakerInstance) -> Result<(), AppError> {
    let mut guard = instance.active_ln_swap.lock()?;
    if guard.as_ref().is_some_and(|p| p.phase.is_running()) {
        return Err(AppError::swap_in_progress());
    }
    *guard = None;
    Ok(())
}

pub async fn list_lightning_swap_reports(
    instance: &Arc<TakerInstance>,
) -> Result<Vec<LightningSwapReportDto>, AppError> {
    let instance = instance.clone();
    tokio::task::spawn_blocking(move || {
        let mut list: Vec<_> = lightning_reports(&instance.data_dir, &instance.journal_key)?
            .into_values()
            .filter(|r| !r.pending)
            .collect();
        list.sort_by_key(|a| std::cmp::Reverse(a.completed_at));
        Ok(list)
    })
    .await
    .map_err(AppError::internal)?
}

/// Lists unresolved Lightning swap records via `Taker::list_lightning_swaps` (redacted —
/// no preimages or keys cross IPC). Fails fast with `SwapInProgress` while a swap holds the taker.
pub async fn list_pending_lightning_swaps(
    instance: &Arc<TakerInstance>,
) -> Result<Vec<PendingLightningSwapDto>, AppError> {
    let instance = instance.clone();
    tokio::task::spawn_blocking(move || {
        let _log = crate::logging::wallet_scope(instance.data_dir.clone());
        let guard = try_lock_taker(&instance.taker)?;
        let Some(taker) = guard.as_ref() else {
            return Err(AppError::not_initialized());
        };
        Ok(taker
            .list_lightning_swaps()?
            .into_iter()
            .map(|s| PendingLightningSwapDto {
                swap_id: s.swap_id,
                direction: s.direction,
                locktime: s.locktime,
                funding_outpoint: s.funding_outpoint,
                value_sat: s.value_sat,
                holds_preimage: s.holds_preimage,
                claim_authorized: s.claim_authorized,
            })
            .collect())
    })
    .await
    .map_err(AppError::internal)?
}

// The crate runs recovery internally on unlock and after a claim. Only its log
// identifies which spend confirmed, including a fee-bumped replacement.
pub(super) fn watch_recovery() -> (crate::logging::ThreadLogGuard, Rc<RefCell<Vec<String>>>) {
    let lines = Rc::new(RefCell::new(Vec::new()));
    let observed = lines.clone();
    let watch = crate::logging::watch_thread_logs(move |target, line| {
        if target == "openswap::taker::lightning_swap" {
            if let Some(row) = line
                .strip_prefix("Lightning recovery (startup): ")
                .or_else(|| line.strip_prefix("Lightning recovery (after a swap-out claim): "))
            {
                observed.borrow_mut().push(row.to_owned());
            } else if let Some(payload) = line
                .strip_prefix("Lightning recovery (startup) failed: General(")
                .or_else(|| {
                    line.strip_prefix(
                        "Lightning recovery (after a swap-out claim) failed: General(",
                    )
                })
                .and_then(|s| {
                    s.split_once("); its records are kept")
                        .map(|(payload, _)| payload)
                })
            {
                // In a partial pass the crate logs all records in one escaped error.
                if let Ok(message) = serde_json::from_str::<String>(payload) {
                    if let Some(rows) = partial_outcomes(&message) {
                        observed.borrow_mut().extend(rows);
                    }
                }
            }
        }
    });
    (watch, lines)
}

fn confirmed_claim(row: &str) -> Option<(&str, String)> {
    let (id, txid) = row.split_once("-out: recovered via our claim ")?;
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((
        id,
        txid.parse::<openswap::bitcoin::Txid>().ok()?.to_string(),
    ))
}

pub(super) fn reconcile(state: &AppState, instance: &TakerInstance, outcomes: &[String]) {
    for (id, txid) in outcomes.iter().filter_map(|s| confirmed_claim(s)) {
        let wallet = &instance.data_dir;
        let key = &instance.journal_key;
        let mut reports = match lightning_reports(wallet, key) {
            Ok(r) => r,
            Err(e) => {
                log::warn!("Cannot read Lightning reports: {}", e.message);
                return;
            }
        };
        let Some(mut report) = reports.remove(id).filter(|r| r.pending) else {
            continue;
        };
        let started = report.completed_at.saturating_sub(report.duration_seconds);
        report.completed_at = now_secs();
        report.duration_seconds = report.completed_at.saturating_sub(started);
        report.claim_txid = txid.clone();
        report.pending = false;
        if let Err(e) = save_lightning_report(wallet, key, &report) {
            log::warn!("Cannot save recovered Lightning report: {}", e.message);
            continue;
        }
        if let Ok(mut progress) = instance.active_ln_swap.lock() {
            if let Some(p) = progress
                .as_mut()
                .filter(|p| p.swap_id.as_deref() == Some(id))
            {
                p.claim_txid = Some(txid);
                p.phase = LightningSwapPhaseDto::Finished;
                p.error = None;
                p.report = Some(report);
            }
        }
        state
            .events
            .publish_for(wallet, AppEvent::LnSwapFinished(id.to_owned()));
    }
}

fn partial_outcomes(message: &str) -> Option<Vec<String>> {
    let (header, outcomes) = message.split_once('\n')?;
    if !header.starts_with("Lightning recovery failed for ") || outcomes.is_empty() {
        return None;
    }
    Some(outcomes.lines().map(str::to_owned).collect())
}

fn recovery_pass(
    state: &AppState,
    instance: &TakerInstance,
    taker: &Taker,
) -> Result<Vec<String>, AppError> {
    let rows =
        match taker.recover_lightning_swaps() {
            Ok(rows) => Some(rows),
            Err(TakerError::General(msg)) => partial_outcomes(&msg),
            Err(_) => None,
        }
        .ok_or_else(|| {
            AppError::new(ErrorCode::LightningNodeError,
        "Could not check Lightning swaps. Check the chain connection and keep Portal running.")
        })?;
    reconcile(state, instance, &rows);
    Ok(rows
        .iter()
        .filter_map(|row| {
            let (id, result) = row.split_once(": ")?;
            let hash = id
                .strip_suffix("-in")
                .or_else(|| id.strip_suffix("-out"))
                .unwrap_or(id);
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let status = if result.starts_with("recovery failed") {
                "check failed, record kept"
            } else if confirmed_claim(row).is_some() {
                "claim confirmed"
            } else if result.starts_with("the maker's refund confirmed") {
                "router refund confirmed"
            } else if result.starts_with("already resolved") || result.starts_with("recovered via ")
            {
                "resolved on-chain"
            } else {
                "pending"
            };
            Some(format!("{id}: {status}"))
        })
        .collect())
}

// One worker owns the keepalive until the wallet has no more HTLC records.
// Sleep without holding either the taker mutex or a strong wallet reference.
pub(super) fn schedule_recovery(state: &Arc<AppState>, instance: &Arc<TakerInstance>) {
    if instance.ln_recovery.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = Arc::downgrade(state);
    let wallet = Arc::downgrade(instance);
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(120));
        let (Some(state), Some(instance)) = (app.upgrade(), wallet.upgrade()) else {
            break;
        };
        let Ok(guard) = try_lock_taker(&instance.taker) else {
            continue;
        };
        if !instance.ln_recovery.load(Ordering::Acquire) {
            break;
        }
        let Some(taker) = guard.as_ref() else {
            break;
        };
        if instance.swap_running() {
            continue;
        }
        let _log = crate::logging::wallet_scope(instance.data_dir.clone());
        match recovery_pass(&state, &instance, taker) {
            Err(e) => log::warn!("{}", e.message),
            Ok(rows) => {
                for row in rows {
                    log::info!("Lightning recovery: {row}");
                }
            }
        }
        if taker
            .list_lightning_swaps()
            .is_ok_and(|rows| rows.is_empty())
        {
            instance.ln_recovery.store(false, Ordering::Release);
            drop(guard);
            super::taker_wallet::release_if_unused(&state, &instance.data_dir);
            break;
        }
    });
}

pub async fn recover_lightning_swaps(
    state: &Arc<AppState>,
    instance: &Arc<TakerInstance>,
) -> Result<Vec<String>, AppError> {
    if instance.swap_running() {
        return Err(AppError::swap_in_progress());
    }
    let instance = instance.clone();
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let _log = crate::logging::wallet_scope(instance.data_dir.clone());
        let guard = try_lock_taker(&instance.taker)?;
        let taker = guard.as_ref().ok_or_else(AppError::not_initialized)?;
        recovery_pass(&state, &instance, taker)
    })
    .await
    .map_err(AppError::internal)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn funded_failures_warn_even_without_a_progress_log() {
        let mut progress = sample_progress();
        let error = || TakerError::General("interrupted".into());
        let funded = swap_error(error(), Some(&progress), Some("tx:1".into()), false);
        assert_eq!(funded.code, ErrorCode::ContractsBroadcasted);
        assert_eq!(funded.details.unwrap()["fundingOutpoint"], "tx:1");
        assert_eq!(
            swap_error(error(), Some(&progress), None, false).code,
            ErrorCode::Internal
        );
        progress.phase = LightningSwapPhaseDto::Routing;
        assert_eq!(
            swap_error(error(), Some(&progress), None, false).code,
            ErrorCode::ContractsBroadcasted
        );
    }

    #[test]
    fn routed_request_requires_both_routers_and_rejects_locktime() {
        let mut request =
            serde_json::json!({"amountSats":1000,"minConfirmations":1,"firstRouter":"a"});
        assert!(serde_json::from_value::<LightningSwapRequest>(request.clone()).is_err());
        request["secondRouter"] = "b".into();
        assert!(serde_json::from_value::<LightningSwapRequest>(request.clone()).is_ok());
        request["locktime"] = 1.into();
        assert!(serde_json::from_value::<LightningSwapRequest>(request).is_err());
    }

    #[test]
    fn partial_pass_keeps_confirmations_beside_failures() {
        let id = "ab".repeat(32);
        let tx = "01".repeat(32);
        let error = format!("Lightning recovery failed for 1 of 2 record(s); every record was tried, and the failed ones are kept:\n{id}-in: recovery failed: error\n{id}-out: recovered via our claim {tx}");
        let rows = partial_outcomes(&error).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(confirmed_claim(&rows[0]).is_none());
        assert_eq!(confirmed_claim(&rows[1]), Some((id.as_str(), tx)));
        assert!(partial_outcomes("unrelated error").is_none());
    }

    #[test]
    fn only_confirmed_wallet_claims_settle_reports() {
        let id = "ab".repeat(32);
        let tx = "12".repeat(32);
        assert_eq!(
            confirmed_claim(&format!("{id}-out: recovered via our claim {tx}")),
            Some((id.as_str(), tx.clone()))
        );
        for row in [
            format!("{id}-in: recovered via our claim {tx}"),
            format!("{id}-out: recovered via {tx}"),
            format!("{id}-out: recovered via our claim invalid"),
            format!("{id}-out: the maker's refund confirmed"),
        ] {
            assert!(confirmed_claim(&row).is_none());
        }
    }

    fn sample_progress() -> LightningSwapProgressDto {
        LightningSwapProgressDto {
            swap_id: None,
            phase: LightningSwapPhaseDto::Negotiating,
            amount_sats: 50_000,
            first_router: None,
            second_router: None,
            min_confirmations: 1,
            funding_outpoint: None,
            claim_txid: None,
            error: None,
            report: None,
            started_at: 100,
        }
    }

    #[test]
    fn routed_log_lines_advance_progress_in_order() {
        let mut p = sample_progress();
        observe_log_line(
            &mut p,
            "HTLC funding broadcast: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:0, waiting for 1 conf",
        );
        assert_eq!(p.phase, LightningSwapPhaseDto::Funding);
        assert_eq!(
            p.funding_outpoint.as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:0")
        );

        observe_log_line(
            &mut p,
            "routed swap deadbeef: hop 1 funded at aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:0",
        );
        assert_eq!(p.phase, LightningSwapPhaseDto::Routing);
        assert_eq!(p.swap_id.as_deref(), Some("deadbeef"));

        observe_log_line(
            &mut p,
            "routed swap deadbeef: hop 2 claimed in bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        );
        assert_eq!(p.phase, LightningSwapPhaseDto::Claiming);
        assert_eq!(
            p.claim_txid.as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
    }

    #[test]
    fn sealed_reports_round_trip() {
        let dir = std::env::temp_dir().join(format!("portal-ln-rep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = crate::ops::taker_journal::derive_key(&dir, Some("test-pass".into())).unwrap();
        let report = LightningSwapReportDto {
            pending: false,
            swap_id: "abc123".into(),
            first_router: "r1.onion:6102".into(),
            second_router: "r2.onion:6102".into(),
            sent_sats: 51_000,
            received_sats: 50_000,
            first_fee_sats: 500,
            second_fee_sats: 500,
            funding_outpoint: "0000:0".into(),
            claim_txid: "1111".into(),
            min_confirmations: 1,
            duration_seconds: 12,
            completed_at: 1_700_000_000,
        };
        save_lightning_report(&dir, &key, &report).unwrap();
        // Re-deriving on a fresh unlock (with no swaps.journal present) must recover the salt.
        let reopened =
            crate::ops::taker_journal::derive_key(&dir, Some("test-pass".into())).unwrap();
        let loaded = lightning_reports(&dir, &reopened).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded["abc123"].received_sats, 50_000);
        let path = dir.join("ln_swaps.journal");
        std::fs::write(&path, b"corrupt").unwrap();
        assert!(save_lightning_report(&dir, &reopened, &report).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"corrupt");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
