"""Console entry points for the fixed BioMCP WHO public-data experiments."""

import argparse
import os
import stat
from contextlib import contextmanager

from .io import EXPERIMENT_ROOT, RESULTS_DIR, UPSTREAM_CACHE_DIR, WORK_DIR
from .probes import (
    run_probe_suite,
    write_api_linkage_probe_result,
    write_metadata_probe_result,
    write_schema_probe_result,
    write_vaccine_identity_probe_result,
)
from .reports import build_full_scale_results, write_regression_control_result, write_validation_result


def _owned_entry(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
        raise ValueError(f"The WHO workspace contains a linked path: {path}")
    return info


@contextmanager
def _workspace_lock():
    if not EXPERIMENT_ROOT.name or ".." in EXPERIMENT_ROOT.parts:
        raise ValueError("Choose a WHO workspace directory without parent-directory components.")
    _owned_entry(EXPERIMENT_ROOT)
    EXPERIMENT_ROOT.mkdir(parents=True, exist_ok=True)
    lock_path = EXPERIMENT_ROOT / ".run.lock"
    info = _owned_entry(lock_path)
    if info is not None and not stat.S_ISREG(info.st_mode):
        raise ValueError("The WHO workspace lock must be a regular file.")
    descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(descriptor, "r+b") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError("The WHO workspace lock must be a regular file.")
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise RuntimeError(f"The WHO workspace is already in use or could not be locked: {EXPERIMENT_ROOT}") from error
        for directory in (RESULTS_DIR, WORK_DIR, UPSTREAM_CACHE_DIR):
            _owned_entry(directory)
            directory.mkdir(exist_ok=True)
            for child in directory.iterdir():
                info = _owned_entry(child)
                if info is not None and not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
                    raise ValueError(f"The WHO workspace contains an unsupported path: {child}")
        yield


def _run(description, action):
    parser = argparse.ArgumentParser(
        description=description,
        epilog=("Reports and public data cache share .biomcp-who-vaccines in the current directory. "
                "Set BIOMCP_WHO_WORKSPACE to use another directory for all commands."),
    )
    parser.parse_args()
    try:
        with _workspace_lock():
            return action()
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")


def schema_probe_main():
    _run("Compare schemas in the public WHO lists.", write_schema_probe_result)


def vaccine_identity_probe_main():
    _run("Compare public catalog names with MyChem search results.", write_vaccine_identity_probe_result)


def api_linkage_probe_main():
    _run("Summarize links in the WHO active pharmaceutical ingredients list.", write_api_linkage_probe_result)


def metadata_probe_main():
    _run("Summarize WHO list and immunization device metadata.", write_metadata_probe_result)


def run_all_probes_main():
    _run("Run the four public-data probes and save their baseline reports.", run_probe_suite)


def build_full_scale_results_main():
    result = _run("Build the full set of WHO public-data reports.", build_full_scale_results)
    for key in ("probe_summary", "validation", "sample_records", "loader_design", "full_scale_results"):
        print(result.artifact_paths[key])


def regression_control_main():
    _run("Compare current results with the baseline from who-vaccines-run-all-probes.", write_regression_control_result)
    print(RESULTS_DIR / "who_regression_control.json")


def validate_main():
    _run("Validate the shape and fields of the public WHO data.", write_validation_result)
    print(RESULTS_DIR / "who_validation.json")
