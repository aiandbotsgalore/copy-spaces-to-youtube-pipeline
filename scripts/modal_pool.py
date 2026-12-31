#!/usr/bin/env python3
"""
scripts/modal_pool.py

Shared Modal workspace pool + strict free-credit guardrail for SpacePipe.

Treats all configured Modal accounts (e.g. michaelfoy87, spacepipe-public, etc.)
as one shared pool usable for both personal transcription and spacepipe.app.

Before ANY Modal job runs:
  1. Discovers all configured Modal accounts from env vars and ~/.modal.toml.
  2. Queries live `modal billing summary --json` for each account.
  3. Rejects any workspace with billed_cost > $0.00 or remaining free credit
     below the safety buffer (default $1.00 out of $30.00/mo free credits).
  4. Fail-closed: if billing cannot be verified, the account is NOT eligible.
  5. Selects the eligible workspace with the most remaining free credit
     (and optionally verifies the target Modal app/function is deployed there).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover
    tomllib = None  # type: ignore[assignment]

DEFAULT_FREE_MONTHLY_CREDITS_USD = 30.0
DEFAULT_MIN_FREE_BUFFER_USD = 1.0


class ModalFreeCreditExhaustedError(RuntimeError):
    """Raised when no Modal workspace in the shared pool has free credits remaining."""


@dataclass(frozen=True)
class ModalPoolAccount:
    name: str
    token_id: str
    token_secret: str
    free_cap_usd: float = DEFAULT_FREE_MONTHLY_CREDITS_USD
    source: str = "env"


@dataclass
class ModalAccountStatus:
    name: str
    source: str
    ok: bool
    billed_cost: float
    metered_cost: float
    credits_used: float
    free_cap_usd: float
    free_remaining_usd: float
    eligible: bool
    reason: str
    app_ready: Optional[bool] = None
    error: Optional[str] = None

    def to_safe_dict(self) -> Dict[str, Any]:
        """Serializable dict guaranteed to contain no token credentials."""
        return asdict(self)


def _float_env(env: Mapping[str, str], key: str, default: float) -> float:
    raw = (env.get(key) or "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _parse_modal_toml(path: Path) -> List[Tuple[str, str, str]]:
    """Returns list of (profile_name, token_id, token_secret) from ~/.modal.toml."""
    if not path.is_file():
        return []
    text = path.read_text(encoding="utf-8", errors="replace")
    out: List[Tuple[str, str, str]] = []
    if tomllib is not None:
        try:
            parsed = tomllib.loads(text)
            for section, vals in parsed.items():
                if not isinstance(vals, dict):
                    continue
                tid = str(vals.get("token_id") or "").strip()
                tsec = str(vals.get("token_secret") or "").strip()
                if tid and tsec:
                    out.append((str(section).strip(), tid, tsec))
            return out
        except Exception:
            pass

    # Regex fallback for older Python or malformed non-credential sections
    current: Optional[str] = None
    buckets: Dict[str, Dict[str, str]] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        m_sec = re.match(r"^\[([^\]]+)\]$", line)
        if m_sec:
            current = m_sec.group(1).strip().strip('"').strip("'")
            buckets.setdefault(current, {})
            continue
        if current and "=" in line:
            k, v = line.split("=", 1)
            buckets[current][k.strip()] = v.strip().strip('"').strip("'")
    for section, vals in buckets.items():
        tid = vals.get("token_id", "").strip()
        tsec = vals.get("token_secret", "").strip()
        if tid and tsec:
            out.append((section, tid, tsec))
    return out


def discover_modal_accounts(
    env: Optional[Mapping[str, str]] = None,
    modal_toml_path: Optional[Path] = None,
    include_local_toml: bool = True,
) -> List[ModalPoolAccount]:
    """
    Discovers all Modal accounts in the shared pool from:
      1. MODAL_ACCOUNTS_JSON (JSON list of {name, token_id, token_secret, free_cap_usd?})
      2. MODAL_TOKEN_ID / MODAL_TOKEN_SECRET
      3. MODAL_PUBLIC_TOKEN_ID / MODAL_PUBLIC_TOKEN_SECRET
      4. MODAL_POOL_1_TOKEN_ID..MODAL_POOL_10_TOKEN_ID (+ _TOKEN_SECRET)
      5. Local ~/.modal.toml profiles (deduplicated by token_id)
    """
    active_env = env if env is not None else os.environ
    default_cap = _float_env(
        active_env,
        "MODAL_FREE_MONTHLY_CREDITS_USD",
        DEFAULT_FREE_MONTHLY_CREDITS_USD,
    )

    toml_path = modal_toml_path
    if toml_path is None:
        cfg_override = (active_env.get("MODAL_CONFIG_PATH") or "").strip()
        toml_path = Path(cfg_override) if cfg_override else (Path.home() / ".modal.toml")

    ignore_toml = (active_env.get("MODAL_POOL_IGNORE_TOML") or "").strip().lower() in ("1", "true", "yes")
    toml_entries = _parse_modal_toml(toml_path) if (include_local_toml and not ignore_toml) else []
    toml_names_by_tid = {tid: prof for prof, tid, _ in toml_entries}

    accounts: List[ModalPoolAccount] = []
    seen_token_ids: set[str] = set()

    def _add(name: str, tid: str, tsec: str, cap: float, source: str) -> None:
        clean_id = tid.strip()
        clean_sec = tsec.strip()
        if not clean_id or not clean_sec or clean_id in seen_token_ids:
            return
        resolved_name = name.strip() or toml_names_by_tid.get(clean_id) or f"modal-{len(accounts) + 1}"
        if resolved_name == "primary" and clean_id in toml_names_by_tid:
            resolved_name = toml_names_by_tid[clean_id]
        seen_token_ids.add(clean_id)
        accounts.append(
            ModalPoolAccount(
                name=resolved_name,
                token_id=clean_id,
                token_secret=clean_sec,
                free_cap_usd=cap,
                source=source,
            )
        )

    # 1. Explicit JSON pool
    raw_json = (active_env.get("MODAL_ACCOUNTS_JSON") or "").strip()
    if raw_json:
        try:
            items = json.loads(raw_json)
            if isinstance(items, list):
                for idx, item in enumerate(items, 1):
                    if not isinstance(item, dict):
                        continue
                    cap = float(item.get("free_cap_usd") or default_cap)
                    _add(
                        str(item.get("name") or f"pool-json-{idx}"),
                        str(item.get("token_id") or ""),
                        str(item.get("token_secret") or ""),
                        cap,
                        "MODAL_ACCOUNTS_JSON",
                    )
        except Exception:
            pass

    # 2. Primary env pair
    _add(
        (active_env.get("MODAL_ACCOUNT_NAME") or "primary").strip(),
        active_env.get("MODAL_TOKEN_ID") or "",
        active_env.get("MODAL_TOKEN_SECRET") or "",
        default_cap,
        "MODAL_TOKEN_ID",
    )

    # 3. Shared public workspace env pair
    _add(
        (active_env.get("MODAL_PUBLIC_ACCOUNT_NAME") or "spacepipe-public").strip(),
        active_env.get("MODAL_PUBLIC_TOKEN_ID") or "",
        active_env.get("MODAL_PUBLIC_TOKEN_SECRET") or "",
        _float_env(active_env, "MODAL_PUBLIC_FREE_CAP_USD", default_cap),
        "MODAL_PUBLIC_TOKEN_ID",
    )

    # 4. Numbered pool slots (MODAL_POOL_1..10)
    for i in range(1, 11):
        tid = active_env.get(f"MODAL_POOL_{i}_TOKEN_ID") or ""
        tsec = active_env.get(f"MODAL_POOL_{i}_TOKEN_SECRET") or ""
        if tid and tsec:
            _add(
                (active_env.get(f"MODAL_POOL_{i}_NAME") or f"pool-{i}").strip(),
                tid,
                tsec,
                _float_env(active_env, f"MODAL_POOL_{i}_FREE_CAP_USD", default_cap),
                f"MODAL_POOL_{i}",
            )

    # 5. Local ~/.modal.toml profiles
    for prof, tid, tsec in toml_entries:
        _add(prof, tid, tsec, default_cap, "modal.toml")

    return accounts


def evaluate_billing_payload(
    account: ModalPoolAccount,
    payload: Mapping[str, Any],
    min_free_usd: float = DEFAULT_MIN_FREE_BUFFER_USD,
) -> ModalAccountStatus:
    """Evaluates a `modal billing summary --json` payload against the strict $0-paid rule."""
    try:
        billed_cost = float(payload.get("billed_cost") or 0.0)
        metered_cost = float(payload.get("metered_cost") or 0.0)
        adjustments = payload.get("adjustments") or {}
        if not isinstance(adjustments, Mapping):
            adjustments = {}
        credits_used = abs(float(adjustments.get("credits") or 0.0))
    except (TypeError, ValueError) as exc:
        return ModalAccountStatus(
            name=account.name,
            source=account.source,
            ok=False,
            billed_cost=0.0,
            metered_cost=0.0,
            credits_used=0.0,
            free_cap_usd=account.free_cap_usd,
            free_remaining_usd=0.0,
            eligible=False,
            reason="invalid_billing_payload",
            error=str(exc),
        )

    if billed_cost > 0.0:
        return ModalAccountStatus(
            name=account.name,
            source=account.source,
            ok=True,
            billed_cost=round(billed_cost, 4),
            metered_cost=round(metered_cost, 4),
            credits_used=round(credits_used, 4),
            free_cap_usd=account.free_cap_usd,
            free_remaining_usd=0.0,
            eligible=False,
            reason=f"billed_charges_active (${billed_cost:.2f} billed)",
        )

    free_remaining = max(0.0, round(account.free_cap_usd - credits_used, 4))
    if free_remaining < min_free_usd:
        return ModalAccountStatus(
            name=account.name,
            source=account.source,
            ok=True,
            billed_cost=0.0,
            metered_cost=round(metered_cost, 4),
            credits_used=round(credits_used, 4),
            free_cap_usd=account.free_cap_usd,
            free_remaining_usd=free_remaining,
            eligible=False,
            reason=f"free_credit_below_buffer (${free_remaining:.2f} < ${min_free_usd:.2f})",
        )

    return ModalAccountStatus(
        name=account.name,
        source=account.source,
        ok=True,
        billed_cost=0.0,
        metered_cost=round(metered_cost, 4),
        credits_used=round(credits_used, 4),
        free_cap_usd=account.free_cap_usd,
        free_remaining_usd=free_remaining,
        eligible=True,
        reason="free_credit_available",
    )


def fetch_account_billing_status(
    account: ModalPoolAccount,
    min_free_usd: float = DEFAULT_MIN_FREE_BUFFER_USD,
    timeout_sec: int = 25,
) -> ModalAccountStatus:
    """Queries live `modal billing summary --json` for one account. Fail-closed on error."""
    child_env = dict(os.environ)
    child_env.pop("MODAL_PROFILE", None)
    child_env["MODAL_TOKEN_ID"] = account.token_id
    child_env["MODAL_TOKEN_SECRET"] = account.token_secret

    try:
        res = subprocess.run(
            [sys.executable, "-m", "modal", "billing", "summary", "--json"],
            env=child_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
        )
    except Exception as exc:
        return ModalAccountStatus(
            name=account.name,
            source=account.source,
            ok=False,
            billed_cost=0.0,
            metered_cost=0.0,
            credits_used=0.0,
            free_cap_usd=account.free_cap_usd,
            free_remaining_usd=0.0,
            eligible=False,
            reason="billing_cli_error",
            error=str(exc)[:240],
        )

    if res.returncode != 0:
        err = (res.stderr or res.stdout or "").strip().splitlines()
        summary_err = err[-1][:240] if err else f"exit code {res.returncode}"
        return ModalAccountStatus(
            name=account.name,
            source=account.source,
            ok=False,
            billed_cost=0.0,
            metered_cost=0.0,
            credits_used=0.0,
            free_cap_usd=account.free_cap_usd,
            free_remaining_usd=0.0,
            eligible=False,
            reason="billing_cli_failed",
            error=summary_err,
        )

    try:
        payload = json.loads(res.stdout)
        if not isinstance(payload, dict):
            raise ValueError("billing summary JSON is not an object")
    except Exception as exc:
        return ModalAccountStatus(
            name=account.name,
            source=account.source,
            ok=False,
            billed_cost=0.0,
            metered_cost=0.0,
            credits_used=0.0,
            free_cap_usd=account.free_cap_usd,
            free_remaining_usd=0.0,
            eligible=False,
            reason="billing_json_parse_error",
            error=str(exc)[:240],
        )

    return evaluate_billing_payload(account, payload, min_free_usd=min_free_usd)


def check_app_deployed_on_account(
    account: ModalPoolAccount,
    app_name: str,
    function_name: Optional[str] = None,
    timeout_sec: int = 20,
) -> Tuple[bool, Optional[str]]:
    """Checks whether a Modal app/function is deployed on the given workspace."""
    child_env = dict(os.environ)
    child_env.pop("MODAL_PROFILE", None)
    child_env["MODAL_TOKEN_ID"] = account.token_id
    child_env["MODAL_TOKEN_SECRET"] = account.token_secret

    if function_name:
        probe_code = (
            "import modal, sys\n"
            "fn = modal.Function.from_name(sys.argv[1], sys.argv[2])\n"
            "fn.hydrate()\n"
            "print('OK')\n"
        )
        cmd = [sys.executable, "-c", probe_code, app_name, function_name]
    else:
        probe_code = (
            "import modal, sys\n"
            "app = modal.App.lookup(sys.argv[1], create_if_missing=False)\n"
            "print(app.app_id)\n"
        )
        cmd = [sys.executable, "-c", probe_code, app_name]

    try:
        res = subprocess.run(
            cmd,
            env=child_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
        )
        if res.returncode == 0:
            return True, None
        lines = (res.stderr or res.stdout or "").strip().splitlines()
        return False, (lines[-1][:200] if lines else f"exit code {res.returncode}")
    except Exception as exc:
        return False, str(exc)[:200]


def select_free_modal_account(
    *,
    env: Optional[Mapping[str, str]] = None,
    modal_toml_path: Optional[Path] = None,
    include_local_toml: bool = True,
    min_free_usd: Optional[float] = None,
    require_app: Optional[str] = None,
    require_function: Optional[str] = None,
    billing_fetcher: Optional[Callable[[ModalPoolAccount, float], ModalAccountStatus]] = None,
    app_checker: Optional[Callable[[ModalPoolAccount, str, Optional[str]], Tuple[bool, Optional[str]]]] = None,
) -> Tuple[Optional[ModalPoolAccount], Optional[ModalAccountStatus], List[ModalAccountStatus]]:
    """
    Evaluates all accounts in the shared Modal pool and selects the eligible
    workspace with the most remaining free credits (strictly $0.00 billed).
    """
    active_env = env if env is not None else os.environ
    effective_min = (
        min_free_usd
        if min_free_usd is not None
        else _float_env(active_env, "MODAL_MIN_FREE_BUFFER_USD", DEFAULT_MIN_FREE_BUFFER_USD)
    )
    fetcher = billing_fetcher or (lambda acc, buf: fetch_account_billing_status(acc, min_free_usd=buf))
    checker = app_checker or check_app_deployed_on_account

    accounts = discover_modal_accounts(
        env=active_env,
        modal_toml_path=modal_toml_path,
        include_local_toml=include_local_toml,
    )
    if not accounts:
        return None, None, []

    paired: List[Tuple[ModalPoolAccount, ModalAccountStatus]] = []
    for acc in accounts:
        st = fetcher(acc, effective_min)
        paired.append((acc, st))

    # Rank eligible candidates by highest remaining free credit first
    candidates = [
        (acc, st) for acc, st in paired if st.eligible
    ]
    candidates.sort(key=lambda pair: pair[1].free_remaining_usd, reverse=True)

    selected_acc: Optional[ModalPoolAccount] = None
    selected_status: Optional[ModalAccountStatus] = None

    for acc, st in candidates:
        if require_app:
            deployed, err = checker(acc, require_app, require_function)
            st.app_ready = deployed
            if not deployed:
                st.eligible = False
                st.reason = f"app_not_deployed ({require_app})"
                st.error = err
                continue
        selected_acc = acc
        selected_status = st
        break

    all_statuses = [st for _, st in paired]
    return selected_acc, selected_status, all_statuses


def format_pool_summary(
    statuses: List[ModalAccountStatus],
    selected: Optional[ModalAccountStatus],
) -> str:
    if not statuses:
        return "[!] Modal Pool: No Modal accounts configured (checked env vars and ~/.modal.toml)."
    lines = ["[*] Shared Modal Pool Free-Credit Check:"]
    for st in statuses:
        marker = "SELECTED" if (selected and st.name == selected.name) else ("OK" if st.eligible else "SKIP")
        err_part = f" | err={st.error}" if st.error else ""
        lines.append(
            f"    [{marker:8s}] {st.name} ({st.source}): "
            f"free_remaining=${st.free_remaining_usd:.2f}/${st.free_cap_usd:.2f}, "
            f"credits_used=${st.credits_used:.2f}, billed=${st.billed_cost:.2f} — {st.reason}{err_part}"
        )
    if selected:
        lines.append(
            f"[✓] Using Modal workspace '{selected.name}' "
            f"(${selected.free_remaining_usd:.2f} free credit left, $0.00 billed)."
        )
    else:
        lines.append(
            "[!] Guardrail active: NO Modal workspace has free monthly credits remaining above buffer; "
            "refusing to incur paid charges."
        )
    return "\n".join(lines)


def activate_free_modal_account(
    *,
    min_free_usd: Optional[float] = None,
    require_app: Optional[str] = None,
    require_function: Optional[str] = None,
    verbose: bool = True,
) -> Tuple[ModalPoolAccount, ModalAccountStatus]:
    """
    Selects the best free-credit Modal account and binds MODAL_TOKEN_ID / MODAL_TOKEN_SECRET
    into os.environ (clearing MODAL_PROFILE). Raises ModalFreeCreditExhaustedError if none available.
    """
    acc, st, all_statuses = select_free_modal_account(
        min_free_usd=min_free_usd,
        require_app=require_app,
        require_function=require_function,
    )
    if verbose:
        print(format_pool_summary(all_statuses, st))
    if not acc or not st:
        raise ModalFreeCreditExhaustedError(
            "No Modal workspace in the shared pool has free monthly credits remaining "
            "(guardrail blocked paid spillover)."
        )
    os.environ.pop("MODAL_PROFILE", None)
    os.environ["MODAL_TOKEN_ID"] = acc.token_id
    os.environ["MODAL_TOKEN_SECRET"] = acc.token_secret
    os.environ["MODAL_SELECTED_WORKSPACE"] = acc.name
    return acc, st


def _write_github_kv(path_env_var: str, pairs: Mapping[str, str]) -> None:
    target = (os.environ.get(path_env_var) or "").strip()
    if not target:
        return
    with open(target, "a", encoding="utf-8") as fh:
        for k, v in pairs.items():
            fh.write(f"{k}={v}\n")


def main() -> int:
    parser = argparse.ArgumentParser(description="SpacePipe Shared Modal Pool & Free-Credit Guardrail")
    parser.add_argument("--check", action="store_true", help="Print pool status table")
    parser.add_argument("--json", action="store_true", help="Print safe JSON summary (never includes secrets)")
    parser.add_argument("--require-app", type=str, default=None, help="Verify this Modal app is deployed on the chosen workspace")
    parser.add_argument("--require-function", type=str, default=None, help="Verify this Modal function exists in --require-app")
    parser.add_argument("--min-free-usd", type=float, default=None, help="Minimum remaining free credit safety buffer in USD")
    parser.add_argument("--github-env", action="store_true", help="Write selected MODAL_TOKEN_ID/SECRET to $GITHUB_ENV (masked)")
    parser.add_argument("--github-output", action="store_true", help="Write has_free_modal/modal_account/modal_free_remaining to $GITHUB_OUTPUT")
    parser.add_argument("--allow-empty", action="store_true", help="Exit 0 even when no free Modal account is available")
    args = parser.parse_args()

    acc, st, all_statuses = select_free_modal_account(
        min_free_usd=args.min_free_usd,
        require_app=args.require_app,
        require_function=args.require_function,
    )

    if args.github_env and acc and st:
        # Mask credentials in GitHub Actions logs before exporting to GITHUB_ENV
        print(f"::add-mask::{acc.token_id}")
        print(f"::add-mask::{acc.token_secret}")
        _write_github_kv(
            "GITHUB_ENV",
            {
                "MODAL_TOKEN_ID": acc.token_id,
                "MODAL_TOKEN_SECRET": acc.token_secret,
                "MODAL_SELECTED_WORKSPACE": acc.name,
            },
        )

    if args.github_output:
        _write_github_kv(
            "GITHUB_OUTPUT",
            {
                "has_free_modal": "true" if (acc and st) else "false",
                "modal_account": st.name if st else "",
                "modal_free_remaining": f"{st.free_remaining_usd:.2f}" if st else "0.00",
            },
        )

    if args.json:
        print(
            json.dumps(
                {
                    "has_free_modal": bool(acc and st),
                    "selected": st.to_safe_dict() if st else None,
                    "accounts": [s.to_safe_dict() for s in all_statuses],
                },
                indent=2,
            )
        )
    else:
        print(format_pool_summary(all_statuses, st))

    if acc and st:
        return 0
    return 0 if args.allow_empty else 2


if __name__ == "__main__":
    raise SystemExit(main())
