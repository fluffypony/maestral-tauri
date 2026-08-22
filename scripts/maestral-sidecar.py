"""Frozen entry point for the Maestral daemon sidecar."""

from multiprocessing import freeze_support as multiprocessing_freeze_support


def main() -> None:
    multiprocessing_freeze_support()

    from maestral.cli import freeze_support as cli_freeze_support
    from maestral.daemon import freeze_support as daemon_freeze_support

    cli_freeze_support()
    daemon_freeze_support()

    from maestral.cli import main as cli_main

    cli_main(prog_name="maestral-ng")


if __name__ == "__main__":
    main()
