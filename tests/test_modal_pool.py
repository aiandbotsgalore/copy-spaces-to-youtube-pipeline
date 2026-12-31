"""Unit tests for scripts/modal_pool.py (shared Modal pool + free-credit guardrail)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import sys

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

import modal_pool as mp


def test_discover_accounts_merges_env_and_toml_with_dedup(tmp_path: Path) -> None:
    toml_file = tmp_path / ".modal.toml"
    toml_file.write_text(
        '[michaelfoy87]\ntoken_id = "ak-one"\ntoken_secret = "as-one"\n\n'
        '[spacepipe-public]\ntoken_id = "ak-two"\ntoken_secret = "as-two"\n',
        encoding="utf-8",
    )
    env = {
        "MODAL_TOKEN_ID": "ak-one",
        "MODAL_TOKEN_SECRET": "as-one",
        "MODAL_POOL_2_TOKEN_ID": "ak-three",
        "MODAL_POOL_2_TOKEN_SECRET": "as-three",
        "MODAL_POOL_2_NAME": "spare-gpu",
    }
    accounts = mp.discover_modal_accounts(env=env, modal_toml_path=toml_file)
    assert [a.token_id for a in accounts] == ["ak-one", "ak-three", "ak-two"]
    # Generic "primary" inherits the friendly name from ~/.modal.toml when token_id matches
    assert [a.name for a in accounts] == ["michaelfoy87", "spare-gpu", "spacepipe-public"]


def test_evaluate_billing_blocks_any_paid_charges() -> None:
    acc = mp.ModalPoolAccount(name="michaelfoy87", token_id="ak-1", token_secret="as-1")
    st = mp.evaluate_billing_payload(
        acc,
        {
            "metered_cost": "55.05",
            "billed_cost": "23.46",
            "adjustments": {"credits": "-30.00"},
        },
        min_free_usd=1.0,
    )
    assert st.ok is True
    assert st.eligible is False
    assert st.free_remaining_usd == 0.0
    assert st.billed_cost == 23.46


def test_evaluate_billing_blocks_when_below_safety_buffer() -> None:
    acc = mp.ModalPoolAccount(name="almost-done", token_id="ak-2", token_secret="as-2")
    st = mp.evaluate_billing_payload(
        acc,
        {
            "metered_cost": "29.40",
            "billed_cost": "0E-8",
            "adjustments": {"credits": "-29.40"},
        },
        min_free_usd=1.0,
    )
    assert st.ok is True
    assert st.eligible is False
    assert st.free_remaining_usd == pytest.approx(0.60, abs=1e-4)


def test_select_picks_highest_free_remaining_and_skips_billed_or_undeployed() -> None:
    env = {
        "MODAL_ACCOUNTS_JSON": json.dumps(
            [
                {"name": "billed-acct", "token_id": "ak-1", "token_secret": "as-1"},
                {"name": "free-no-app", "token_id": "ak-2", "token_secret": "as-2"},
                {"name": "free-ready", "token_id": "ak-3", "token_secret": "as-3"},
            ]
        ),
        "MODAL_POOL_IGNORE_TOML": "1",
    }

    fake_billing = {
        "billed-acct": {"metered_cost": "55.0", "billed_cost": "23.46", "adjustments": {"credits": "-30.0"}},
        "free-no-app": {"metered_cost": "0.10", "billed_cost": "0.0", "adjustments": {"credits": "-0.10"}},
        "free-ready": {"metered_cost": "5.00", "billed_cost": "0.0", "adjustments": {"credits": "-5.00"}},
    }

    def _fetch(acc: mp.ModalPoolAccount, buf: float) -> mp.ModalAccountStatus:
        return mp.evaluate_billing_payload(acc, fake_billing[acc.name], min_free_usd=buf)

    def _app_check(acc: mp.ModalPoolAccount, app_name: str, fn_name: str | None) -> tuple[bool, str | None]:
        return (acc.name == "free-ready", None if acc.name == "free-ready" else "NotFoundError")

    acc, st, all_statuses = mp.select_free_modal_account(
        env=env,
        include_local_toml=False,
        min_free_usd=1.0,
        require_app="spacepipe-transcribe",
        require_function="transcribe_job",
        billing_fetcher=_fetch,
        app_checker=_app_check,
    )
    assert acc is not None and acc.name == "free-ready"
    assert st is not None and st.free_remaining_usd == pytest.approx(25.0)
    assert len(all_statuses) == 3
    by_name = {s.name: s for s in all_statuses}
    assert by_name["billed-acct"].eligible is False
    assert by_name["free-no-app"].eligible is False
    assert by_name["free-no-app"].app_ready is False


def test_select_fails_closed_when_all_exhausted_or_errored() -> None:
    env = {
        "MODAL_TOKEN_ID": "ak-err",
        "MODAL_TOKEN_SECRET": "as-secret-never-leak",
        "MODAL_POOL_IGNORE_TOML": "1",
    }

    def _err_fetch(acc: mp.ModalPoolAccount, buf: float) -> mp.ModalAccountStatus:
        return mp.ModalAccountStatus(
            name=acc.name,
            source=acc.source,
            ok=False,
            billed_cost=0.0,
            metered_cost=0.0,
            credits_used=0.0,
            free_cap_usd=acc.free_cap_usd,
            free_remaining_usd=0.0,
            eligible=False,
            reason="billing_cli_failed",
            error="network timeout",
        )

    acc, st, all_statuses = mp.select_free_modal_account(
        env=env,
        include_local_toml=False,
        billing_fetcher=_err_fetch,
    )
    assert acc is None
    assert st is None
    summary = mp.format_pool_summary(all_statuses, st)
    assert "as-secret-never-leak" not in summary
    assert "ak-err" not in summary
    assert "refusing to incur paid charges" in summary.lower()
